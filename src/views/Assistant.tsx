'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { signOut, useSession } from 'next-auth/react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ArrowUp, Check, Link2, Loader2, LogOut, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { Answer, Area } from '@/lib/assistant/types'

type Message = { id: number; from: 'me'; text: string } | { id: number; from: 'bot'; answer: Answer; failed?: string }

const AREA_LABEL: Record<Area, string> = { attendance: 'Attendance & staff', payroll: 'Payroll status', samvadx: 'SamvadX' }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const json = await res.json().catch(() => null)
  if (!json?.success) throw new Error(json?.error ?? 'Something went wrong. Please try again.')
  return json.data as T
}

/** Answers use **bold** only. Built as React text, so names from the database can't inject markup. */
function Rich({ text }: { text: string }) {
  return <>{text.split('**').map((part, i) => (i % 2 ? <strong key={i} className="font-semibold">{part}</strong> : part))}</>
}

const PREVIEW_ROWS = 8

function AnswerTable({ table }: { table: NonNullable<Answer['tables']>[number] }) {
  const [all, setAll] = useState(false)
  const rows = all ? table.rows : table.rows.slice(0, PREVIEW_ROWS)
  return (
    <section>
      <h3 className="mb-1.5 text-sm font-medium">
        {table.title} <span className="font-normal text-muted-foreground">({table.rows.length})</span>
      </h3>
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/60 text-left text-muted-foreground">
            <tr>{table.columns.map((c) => <th key={c} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{c}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t border-border">
                {r.map((v, j) => <td key={j} className={`px-3 py-2 tabular-nums ${j === 0 ? 'min-w-32 font-medium' : ''}`}>{v}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {table.rows.length > PREVIEW_ROWS && (
        <Button variant="link" size="sm" className="h-8 px-0" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${table.rows.length}`}
        </Button>
      )}
    </section>
  )
}

function Suggestions({ items, onPick, disabled }: { items: string[]; onPick: (q: string) => void; disabled: boolean }) {
  return (
    <div className="flex flex-wrap gap-2">
      {items.map((q) => (
        <Button key={q} variant="outline" size="sm" className="h-auto min-h-9 whitespace-normal text-left font-normal" disabled={disabled} onClick={() => onPick(q)}>
          {q}
        </Button>
      ))}
    </div>
  )
}

interface Person { id: string; name: string; email: string; areas: Area[] }

function AccessDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const key = ['assistant-access']
  const { data, error, isLoading } = useQuery({
    queryKey: key, enabled: open,
    queryFn: () => api<{ available: Area[]; people: Person[] }>('/api/assistant/access'),
  })
  const save = useMutation({
    mutationFn: (v: { userId: string; areas: Area[] }) =>
      api('/api/assistant/access', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) }),
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })
  const people = data?.people.filter((p) => `${p.name} ${p.email}`.toLowerCase().includes(search.toLowerCase())) ?? []

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Who can use the assistant</DialogTitle>
          <DialogDescription>
            Tick what each person may ask about. Changes save straight away. Nobody listed here sees salary amounts.
          </DialogDescription>
        </DialogHeader>
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search by name or email" aria-label="Search people" />
        <div className="-mx-1 min-h-32 flex-1 overflow-y-auto px-1">
          {isLoading && <Loader2 className="mx-auto mt-8 h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading" />}
          {error && <p className="py-6 text-sm text-destructive">{error.message}</p>}
          {data && !people.length && (
            <p className="py-6 text-sm text-muted-foreground">
              {data.people.length ? 'No one matches that search.' : 'No employee logins yet. Invite people from Employees first.'}
            </p>
          )}
          <ul className="divide-y divide-border">
            {people.map((p) => (
              <li key={p.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{p.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{p.email}</p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-x-4 gap-y-2">
                  {data!.available.map((a) => (
                    <label key={a} className="flex cursor-pointer items-center gap-2 text-sm">
                      <Checkbox
                        checked={p.areas.includes(a)}
                        disabled={save.isPending}
                        onCheckedChange={(on) => save.mutate({ userId: p.id, areas: on ? [...p.areas, a] : p.areas.filter((x) => x !== a) })}
                      />
                      {AREA_LABEL[a]}
                    </label>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default function Assistant() {
  const { data: session } = useSession()
  const [messages, setMessages] = useState<Message[]>([])
  const [text, setText] = useState('')
  const [managing, setManaging] = useState(false)
  const [copied, setCopied] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const nextId = useRef(0)

  const { data: me, error, isLoading } = useQuery({
    queryKey: ['assistant-me'],
    queryFn: () => api<{ areas: Area[]; starters: string[]; canManage: boolean }>('/api/assistant'),
  })

  const ask = useMutation({
    mutationFn: (question: string) => {
      const last = messages.findLast((m) => m.from === 'bot' && m.answer.context)
      return api<Answer>('/api/assistant', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question, context: last?.from === 'bot' ? last.answer.context : undefined }),
      })
    },
    onMutate: (question) => {
      setMessages((m) => [...m, { id: nextId.current++, from: 'me', text: question }])
      setText('')
    },
    onSuccess: (answer) => setMessages((m) => [...m, { id: nextId.current++, from: 'bot', answer }]),
    onError: (e: Error, question) =>
      setMessages((m) => [...m, { id: nextId.current++, from: 'bot', failed: question, answer: { text: e.message } }]),
    onSettled: () => input.current?.focus({ preventScroll: true }),
  })

  const send = (q: string) => { if (q.trim() && !ask.isPending) ask.mutate(q.trim()) }

  // Show the question at the top with its answer below, rather than jumping to the end of a table.
  useEffect(() => {
    if (messages.length) end.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [messages.length])

  const lastMine = messages.findLastIndex((m) => m.from === 'me')
  const home = session?.user?.role === 'hr_admin' ? '/dashboard' : '/portal'

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/assistant`)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast.error(`Could not copy. The link is ${window.location.origin}/assistant`)
    }
  }

  return (
    <div className="flex h-dvh flex-col bg-background">
      <header className="border-b border-border">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-3">
            <Link href={home} className="shrink-0" aria-label="Back to the HRMS">
              <img src="/lightmodelogo.webp" alt="Axiotta HRMS" className="h-7 w-auto dark:hidden" />
              <img src="/darkmodelogo.webp" alt="Axiotta HRMS" className="hidden h-7 w-auto dark:block" />
            </Link>
            <h1 className="truncate text-sm font-medium">Assistant</h1>
          </div>
          <div className="flex items-center gap-1">
            {me?.canManage && (
              <>
                <Button variant="ghost" size="sm" onClick={copyLink} aria-label="Copy link to share">
                  {copied ? <Check className="h-4 w-4" /> : <Link2 className="h-4 w-4" />}
                  <span className="ml-1.5 hidden sm:inline">{copied ? 'Copied' : 'Copy link'}</span>
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setManaging(true)} aria-label="Who can use it">
                  <Users className="h-4 w-4" /><span className="ml-1.5 hidden sm:inline">Who can use it</span>
                </Button>
              </>
            )}
            <Button variant="ghost" size="sm" onClick={() => signOut({ callbackUrl: '/login?redirect=/assistant' })} aria-label="Sign out">
              <LogOut className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-4 py-6" aria-live="polite">
          {isLoading && <Loader2 className="mx-auto mt-16 h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading" />}
          {error && <p className="mt-16 text-center text-sm text-destructive">{error.message}</p>}

          {me && !me.areas.length && (
            <div className="mt-16 text-center">
              <h2 className="text-lg font-semibold">You don&apos;t have access yet</h2>
              <p className="mt-1 text-sm text-muted-foreground">Ask HR to switch the assistant on for {session?.user?.email ?? 'your login'}, then reload this page.</p>
            </div>
          )}

          {me && me.areas.length > 0 && !messages.length && (
            <div className="mt-10 space-y-5">
              <div>
                <h2 className="text-xl font-semibold">What would you like to know?</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  You can ask about {me.areas.map((a) => AREA_LABEL[a]).join(', ')}. The assistant only answers questions and can&apos;t change anything.
                </p>
              </div>
              <Suggestions items={me.starters} onPick={send} disabled={ask.isPending} />
            </div>
          )}

          <div className="space-y-6">
            {messages.map((m, i) => (
              <div key={m.id} ref={i === lastMine ? end : undefined} className="scroll-mt-4">
                {m.from === 'me' ? (
                  <p className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-lg bg-secondary px-3.5 py-2 text-sm text-secondary-foreground">{m.text}</p>
                ) : (
                  <div className="space-y-4">
                    <p className={`text-[15px] leading-relaxed ${m.failed ? 'text-destructive' : ''}`}><Rich text={m.answer.text} /></p>
                    {m.failed && <Button variant="outline" size="sm" onClick={() => send(m.failed!)}>Try again</Button>}
                    {m.answer.stats && (
                      <dl className="flex flex-wrap gap-x-8 gap-y-3">
                        {m.answer.stats.map((s) => (
                          <div key={s.label} className="flex flex-col-reverse">
                            <dt className="text-xs text-muted-foreground">{s.label}</dt>
                            <dd className="text-xl font-semibold tabular-nums">{s.value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {m.answer.tables?.map((t) => <AnswerTable key={t.title} table={t} />)}
                    {m.answer.note && <p className="text-xs text-muted-foreground">{m.answer.note}</p>}
                    {i === messages.length - 1 && m.answer.suggestions && <Suggestions items={m.answer.suggestions} onPick={send} disabled={ask.isPending} />}
                  </div>
                )}
              </div>
            ))}
            {ask.isPending && (
              <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Looking it up…</p>
            )}
          </div>
        </div>
      </main>

      {me && me.areas.length > 0 && (
        <form className="border-t border-border bg-background" onSubmit={(e) => { e.preventDefault(); send(text) }}>
          <div className="mx-auto flex max-w-3xl items-end gap-2 px-4 py-3">
            <textarea
              ref={input} value={text} rows={1} maxLength={300} autoFocus
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text) } }}
              placeholder="Ask a question" aria-label="Ask a question"
              className="max-h-32 min-h-11 flex-1 resize-none rounded-md border border-input bg-background px-3 py-2.5 text-base focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm [field-sizing:content]"
            />
            <Button type="submit" size="icon" className="h-11 w-11 shrink-0" disabled={!text.trim() || ask.isPending} aria-label="Send">
              <ArrowUp className="h-5 w-5" />
            </Button>
          </div>
        </form>
      )}
      {me?.canManage && <AccessDialog open={managing} onOpenChange={setManaging} />}
    </div>
  )
}
