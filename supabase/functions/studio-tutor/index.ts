import { aiOff, aiOffResponse } from './ai_switch.ts'
// Supabase Edge Function: studio-tutor (the AI tutor)
//   { mode: 'help', lesson_id, message, code?, history? }      lesson help: hints first, never the full answer straight away
//   { mode: 'practice', lesson_id, message, history? }         answers the learner's prompt, then coaches how they asked
//   { mode: 'explain', project_id, message? }                  explains one of the person's projects for a beginner
//   { mode: 'prompt', message, category? }                     turns an idea into a strong, ready-to-use prompt (prompt bank)
//   { mode: 'handoff', history?, page? }                       "Talk to a human": hands the conversation to CDM support
//   { mode: 'poll', session_id, after_id? }                    checks for the team's replies once escalated
//   { mode: 'send', session_id, body }                         sends a message in an already-escalated chat
// Answers { reply, mode, charged, credits, free_left }. Each call uses one of the day's free tutor questions, or credits.
// handoff/poll/send never touch Anthropic or the credit/usage gate -- nothing should stop someone already
// talking to a person from sending or reading messages. Nothing is stored for an ordinary tutor
// conversation; a session only starts (chat_sessions/chat_messages) once a learner asks for a human --
// see migration 20261227090000_ai_chat_handoff.sql. Studio's tutor answers lesson by lesson rather than
// with open tool-calling, so unlike CDM ERP there is no automatic AI-judged escalation here yet -- only
// the learner's own "Talk to a human" button.
//
// Secrets: ANTHROPIC_API_KEY, SECURITY_INGEST_KEY. Optional: STUDIO_TUTOR_MODEL (default claude-haiku-5-5),
//   RESEND_API_KEY + LEAD_EMAIL_FROM/LEAD_EMAIL_TO, TELEGRAM_BOT_TOKEN + TELEGRAM_OWNER_CHAT (the owner's
//   Telegram chat id -- Studio has no /owner bot flow of its own, so this is set directly as a secret).
// Lesson details come from the lesson_meta table (refresh it with node scripts/lesson-meta.mjs). Deploy with "Verify JWT" ON.
import { createClient } from 'npm:@supabase/supabase-js@2'
import { cleanHistory, tutorSystem } from './lib.ts'

async function alertHandoff(info: { person: string; reason: string; sessionId: string }) {
  const text = `CDM Studio: ${info.person} needs a person.\nReason: ${info.reason || 'Asked for a person'}\nOpen it in Partners > Inbox.`
  const jobs: Promise<unknown>[] = []
  const token = Deno.env.get('TELEGRAM_BOT_TOKEN')
  const chat = Deno.env.get('TELEGRAM_OWNER_CHAT')
  if (token && chat) {
    jobs.push(fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: Number(chat), text, disable_web_page_preview: true }),
    }).then(async (r) => { if (!r.ok) console.error('telegram', r.status, (await r.text()).slice(0, 200)) }))
  }
  const resend = Deno.env.get('RESEND_API_KEY')
  if (resend) {
    jobs.push(fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resend}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: Deno.env.get('LEAD_EMAIL_FROM') ?? 'CDM Studio <onboarding@resend.dev>',
        to: [Deno.env.get('LEAD_EMAIL_TO') ?? 'cdmtech26@gmail.com'],
        subject: `CDM Studio: ${info.person} needs a person`,
        text,
      }),
    }).then(async (r) => { if (!r.ok) console.error('handoff email', r.status, (await r.text()).slice(0, 200)) }))
  }
  await Promise.allSettled(jobs)
}

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' }
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
const KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? ''
const MODEL = Deno.env.get('STUDIO_TUTOR_MODEL') ?? 'claude-haiku-5-5'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Meta = { track: string; title: string; kind: string; task: string | null; practice: string | null; hint: string | null; body: string }

// Reports security-relevant events to CDM Partners. Never blocks or slows this function if Partners is unreachable.
const INGEST = 'https://uopvnuzjktebdsavwgbn.supabase.co/functions/v1/security-ingest'
const INGEST_KEY = Deno.env.get('SECURITY_INGEST_KEY') ?? ''
function report(event_type: string, req: Request, status: number) {
  if (!INGEST_KEY) return
  fetch(INGEST, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-ingest-key': INGEST_KEY },
    body: JSON.stringify({
      app_id: 'cdmstudio', event_type, status_returned: status,
      method: req.method, path: new URL(req.url).pathname,
      user_agent_raw: (req.headers.get('user-agent') || '').slice(0, 300),
    }),
    signal: AbortSignal.timeout(2000),
  }).catch(() => {})
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  const url = Deno.env.get('SUPABASE_URL')!
  const db = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } }, auth: { persistSession: false } })
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
  try {
    const { data: { user } } = await db.auth.getUser()
    if (!user) { report('unauthorized_call', req, 401); return json({ error: 'Please sign in again.' }, 401) }
    const b = await req.json().catch(() => ({}))

    // handoff/poll/send never touch the AI, and never check the AI on/off switch -- someone already
    // talking to a person (or starting that conversation) shouldn't be blocked by either.
    if (b.mode === 'poll') {
      const sessionId = String(b.session_id ?? '')
      if (!sessionId) return json({ error: 'Missing session.' }, 400)
      const { data, error } = await admin.rpc('chat_poll', { p_user: user.id, p_session: sessionId, p_after_id: Number(b.after_id) || 0 })
      if (error) return json({ error: 'That chat could not be found.' }, 404)
      return json(data)
    }
    if (b.mode === 'send') {
      const sessionId = String(b.session_id ?? '')
      const text = String(b.body ?? '').trim().slice(0, 4000)
      if (!sessionId || !text) return json({ error: 'Nothing to send.' }, 400)
      const { error } = await admin.rpc('chat_add_message', { p_session: sessionId, p_sender: 'customer', p_body: text })
      if (error) return json({ error: /ended/i.test(error.message) ? error.message : 'Could not send just now.' }, 400)
      return json({ ok: true })
    }
    if (b.mode === 'handoff') {
      const history = cleanHistory(b.history)
      const page = typeof b.page === 'string' ? b.page.slice(0, 200) : null
      const { data: sessionId, error } = await admin.rpc('chat_start_session', {
        p_user: user.id, p_page: page, p_reason: 'Asked for a person',
        p_history: history.map((m) => ({ role: m.role, content: m.content })),
      })
      if (error) return json({ error: 'Could not reach our team just now. Please try WhatsApp instead.' }, 400)
      const { data: me } = await db.from('profiles').select('name').eq('id', user.id).maybeSingle()
      await alertHandoff({ person: me?.name || user.email || 'A learner', reason: 'Asked for a person', sessionId })
      return json({ session_id: sessionId, escalated: true, reply: "I've let our team know. Someone will join this chat shortly -- you can keep typing here." })
    }

    if (await aiOff('cdmstudio')) { report('ai_disabled_call', req, 200); return aiOffResponse(cors) }
    const mode = b.mode === 'practice' || b.mode === 'explain' || b.mode === 'prompt' ? b.mode : 'help'
    const message = typeof b.message === 'string' ? b.message.replace(/\u0000/g, '').trim().slice(0, 2000) : ''
    let lesson: Meta | null = null
    if (typeof b.lesson_id === 'string' && /^[a-z0-9-]{1,60}$/.test(b.lesson_id)) {
      const { data: lm } = await admin.from('lesson_meta').select('meta').eq('id', b.lesson_id).maybeSingle()
      lesson = (lm?.meta as Meta) ?? null
      // an advanced lesson: the tutor helps only people who unlocked it
      if ((lm?.meta as { paid?: boolean } | null)?.paid) {
        const { data: un } = await admin.from('lesson_unlocks').select('lesson_id').eq('user_id', user.id).eq('lesson_id', b.lesson_id).maybeSingle()
        if (!un) return json({ error: 'Unlock this lesson to ask the tutor about it.' }, 403)
      }
    }
    if (mode !== 'explain' && !message) return json({ error: 'Type a question first.' }, 400)
    if (!KEY) return json({ error: 'The tutor is not set up yet. Please try again later.' })

    let project = ''
    if (mode === 'explain') {
      if (typeof b.project_id !== 'string' || !UUID.test(b.project_id)) return json({ error: 'Open a project first.' }, 400)
      const { data: p } = await db.from('projects').select('title, html').eq('id', b.project_id).maybeSingle()
      if (!p) return json({ error: 'That project was not found.' }, 404)
      project = `Project "${p.title}":\n<page>\n${String(p.html).slice(0, 60000)}\n</page>`
    }

    const { data: gate, error: gErr } = await admin.rpc('usage_take', { p_user: user.id, p_kind: 'tutor', p_best: false })
    if (gErr) throw new Error(gErr.message)
    const g = gate?.[0]
    if (!g?.allowed) {
      return json({
        error: g?.reason === 'paused' ? 'The tutor is paused for a short while. Please try again later.'
          : `You have used today's ${g?.day_limit} free tutor questions. They come back tomorrow, or buy credits to keep going now.`,
        limited: true, need_credits: g?.reason !== 'paused',
      })
    }

    const code = typeof b.code === 'string' ? b.code.slice(0, 20000) : ''
    const last = mode === 'explain'
      ? `${project}\n\n${message || 'Explain how this project works, section by section, for a beginner.'}`
      : code ? `${message}\n\nMy current code:\n<code>\n${code}\n</code>` : message
    const category = typeof b.category === 'string' ? b.category.replace(/[^\w ,-]/g, '').slice(0, 40) : ''
    const messages = [...cleanHistory(b.history), { role: 'user', content: mode === 'prompt' ? `${category ? `Category: ${category}\n` : ''}My idea: ${message}` : last }]

    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: mode === 'explain' || mode === 'prompt' ? 1800 : 1000, system: [{ type: 'text', text: tutorSystem(mode, lesson), cache_control: { type: 'ephemeral' } }], messages }),
      signal: AbortSignal.timeout(60_000),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) { console.error('studio-tutor ai', r.status, j?.error?.message); return json({ error: 'The tutor could not answer just now. Please try again.' }) }
    const { data: ch } = await admin.rpc('charge_ai', { p_user: user.id, p_kind: 'tutor', p_mode: g.mode, p_best: false, p_model: MODEL, p_in: Number(j.usage?.input_tokens ?? 0), p_out: Number(j.usage?.output_tokens ?? 0), p_ref: mode })
    const charge = { mode: g.mode, charged: Number(ch?.[0]?.charged ?? 0), credits: Number(ch?.[0]?.balance ?? g.credits), free_left: Number(g.free_left ?? 0) }
    const reply = (j.content ?? []).filter((x: { type: string }) => x.type === 'text').map((x: { text: string }) => x.text).join('\n').trim()
    return json({ reply: reply || 'Sorry, I could not answer that. Try asking another way.', ...charge })
  } catch (e) {
    console.error('studio-tutor', (e as Error).message)
    return json({ error: 'Something went wrong. Please try again.' })
  }
})
