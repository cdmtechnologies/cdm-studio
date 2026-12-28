import { useEffect, useRef, useState } from 'react'
import { callFunction, type FnError } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { Alert, Icon, Md } from './ui'
import { BuyCreditsLink } from './Credits'

export type Msg = { role: 'user' | 'assistant'; content: string; by?: 'human' }
type Session = { id: string; status: 'needs_human' | 'human_active' | 'closed' }
type PollMsg = { id: number; sender: 'ai' | 'customer' | 'human'; body: string }
type PollResult = { status: Session['status']; messages: PollMsg[] }

/**
 * The AI tutor. In lessons it guides with hints (it does not hand over the full answer unless asked twice);
 * in "practice" lessons it answers the learner's prompt and then coaches them on how they asked.
 */
export default function Tutor({ lessonId, mode, code, starters, onReply, title = 'AI tutor' }: {
  lessonId?: string; mode: 'help' | 'practice'; code?: string; starters?: string[]; onReply?: (n: number) => void; title?: string
}) {
  const { session, askSignIn, refresh } = useAuth()
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<FnError | null>(null)
  const [chat, setChat] = useState<Session | null>(null)
  const [lastId, setLastId] = useState(0)
  const [requesting, setRequesting] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { setMsgs([]); setErr(null); setChat(null); setLastId(0) }, [lessonId])
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) }, [msgs, busy])

  // Once escalated, check for the team's reply every few seconds instead of a realtime subscription.
  useEffect(() => {
    if (!chat || chat.status === 'closed') return
    let cancelled = false
    const tick = async () => {
      try {
        const r = await callFunction<PollResult>('studio-tutor', { mode: 'poll', session_id: chat.id, after_id: lastId })
        if (cancelled) return
        const fresh = r.messages.filter((m) => m.sender !== 'customer')
        if (fresh.length) setMsgs((m) => [...m, ...fresh.map((f) => ({ role: 'assistant' as const, content: f.body, by: f.sender === 'human' ? 'human' as const : undefined }))])
        if (r.messages.length) setLastId(r.messages[r.messages.length - 1].id)
        setChat((s) => (s && s.id === chat.id ? { ...s, status: r.status } : s))
      } catch { /* transient -- try again next tick */ }
    }
    const h = setInterval(tick, 5000)
    return () => { cancelled = true; clearInterval(h) }
  }, [chat, lastId])

  async function send(q: string) {
    const question = q.trim().slice(0, 2000)
    if (!question || busy) return
    if (!session) return askSignIn('Create a free account to ask the AI tutor.')
    const next: Msg[] = [...msgs, { role: 'user', content: question }]
    setMsgs(next); setText(''); setBusy(true); setErr(null)
    try {
      if (chat && chat.status !== 'closed') {
        await callFunction('studio-tutor', { mode: 'send', session_id: chat.id, body: question })
      } else {
        const r = await callFunction<{ reply: string }>('studio-tutor', { mode, lesson_id: lessonId, message: question, code: code?.slice(0, 20000), history: next.slice(-8, -1) })
        setMsgs([...next, { role: 'assistant', content: r.reply }])
        refresh()
        onReply?.(next.length)
      }
    } catch (e) {
      setErr(e as FnError)
      setMsgs(msgs)
      setText(question)
    } finally { setBusy(false) }
  }

  async function talkToHuman() {
    if (requesting || chat) return
    if (!session) return askSignIn('Create a free account to talk to a person.')
    setRequesting(true); setErr(null)
    try {
      const r = await callFunction<{ reply: string; session_id?: string }>('studio-tutor', { mode: 'handoff', history: msgs.slice(-8), page: lessonId })
      setMsgs((m) => [...m, { role: 'assistant', content: r.reply, by: 'human' }])
      if (r.session_id) { setChat({ id: r.session_id, status: 'needs_human' }); setLastId(0) }
    } catch (e) {
      setErr(e as FnError)
    } finally { setRequesting(false) }
  }

  const sessionNote = !chat ? '' : chat.status === 'closed'
    ? 'This chat with our team has ended.'
    : chat.status === 'human_active' ? "You're connected with a CDM team member."
    : "We've let our team know -- someone will join this chat shortly."

  return (
    <div className="flex min-h-0 flex-col">
      <p className="mb-2 flex items-center gap-2 text-sm font-semibold text-violet-800"><Icon.sparkle /> {title}</p>
      {sessionNote && <p className={`mb-2 rounded-lg px-3 py-1.5 text-xs font-medium ${chat?.status === 'closed' ? 'bg-slate-100 text-slate-500' : 'bg-amber-50 text-amber-800'}`}>{sessionNote}</p>}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {msgs.length === 0 && starters && (
          <div className="flex flex-wrap gap-2">
            {starters.map((s) => <button key={s} className="chip chip-off text-left" onClick={() => send(s)}>{s}</button>)}
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={m.role === 'user' ? 'ml-8 rounded-2xl rounded-br-sm bg-violet-700 px-3 py-2 text-sm text-white' : 'mr-4 rounded-2xl rounded-bl-sm bg-slate-100 px-3 py-2 text-sm'}>
            {m.by === 'human' && <div className="mb-0.5 text-xs font-semibold text-violet-700">CDM team</div>}
            {m.role === 'user' ? <p className="whitespace-pre-wrap">{m.content}</p> : <Md text={m.content} />}
          </div>
        ))}
        {busy && <p className="text-sm text-slate-500"><span className="animate-pulse">Thinking…</span></p>}
        {err && (
          <Alert>
            {err.message}{' '}
            <BuyCreditsLink err={err} />
          </Alert>
        )}
        <div ref={end} />
      </div>
      <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); send(text) }}>
        <textarea className="input min-h-[44px] flex-1 resize-none" rows={2} value={text} onChange={(e) => setText(e.target.value)} maxLength={2000}
          placeholder={mode === 'practice' ? 'Write your prompt here…' : 'Ask about this lesson…'} aria-label="Message to the tutor"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(text) } }} />
        <button className="btn btn-primary self-end px-3" disabled={busy || !text.trim()} aria-label="Send"><Icon.send /></button>
      </form>
      {!chat && (
        <button type="button" onClick={talkToHuman} disabled={requesting} className="mt-1 self-start text-xs font-medium text-slate-500 underline hover:text-slate-800 disabled:opacity-50">
          {requesting ? 'Connecting…' : 'Talk to a human'}
        </button>
      )}
    </div>
  )
}
