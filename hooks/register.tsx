import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { CiPr, CiRun, CiSnap, Question, SchedJob, Workstream } from '../types'

// Four panes beside the chat:
//   Workstreams (/workstreams): a SQLite tracker (bin/ws.py). Claude subagents are added automatically, with
//     mid-run progress and the git worktrees they touch; anything else (other local agents, PRs, releases)
//     writes to it with `ws.py upsert`.
//   CI & PRs (/ci): open pull requests and recent CI runs from a command that prints one JSON snapshot
//     (default: bin/ci_github.py through the GitHub CLI; any other CI through the ciCommand option).
//   Open questions (/questions): questions with options, pros/cons and a recommendation, from a SQLite store
//     (bin/qs.py). Answers are staged by clicking, then sent into the session as one message.
//   Schedules (/schedules): this session's scheduled jobs (CronList / CronCreate / CronDelete through $.tool.call)
//     and this plugin's own timers. Disabling a job deletes it after saving its definition in $.store;
//     enabling recreates it (with a new id).
const PANE = 'workstreams'
const CI_PANE = 'ci'
const Q_PANE = 'questions'
const S_PANE = 'schedules'
const REFRESH_MS = 5000

const rows = atom({ plugin: 'workstreams', key: 'rows' } as const, [], { shape: 'rows-1' })
const error = atom({ plugin: 'workstreams', key: 'error' } as const, '', { shape: 'error-1' })
const selected = atom({ plugin: 'workstreams', key: 'selected' } as const, '', { shape: 'selected-1' })
const showAll = atom({ plugin: 'workstreams', key: 'showAll' } as const, false, { shape: 'showAll-1' })
// View: recent (active + finished in the last hours), active (nothing finished), all (full history).
const viewMode = atom({ plugin: 'workstreams', key: 'viewMode' } as const, 'recent', { shape: 'viewMode-1' })
const NEXT_VIEW: Record<string, string> = { recent: 'active', active: 'all', all: 'recent' }
const ciEmpty: CiSnap = { generated: 0, main: '', prs: [], runs: [], errors: [] }
const ci = atom({ plugin: 'workstreams', key: 'ci' } as const, ciEmpty, { shape: 'ci-1' })
const ciSelected = atom({ plugin: 'workstreams', key: 'ciSelected' } as const, '', { shape: 'ciSelected-1' })
const ciAllPrs = atom({ plugin: 'workstreams', key: 'ciAllPrs' } as const, false, { shape: 'ciAllPrs-1' })
const ciBusy = atom({ plugin: 'workstreams', key: 'ciBusy' } as const, false, { shape: 'ciBusy-1' })
const questions = atom({ plugin: 'workstreams', key: 'questions' } as const, [], { shape: 'questions-1' })
const qSelected = atom({ plugin: 'workstreams', key: 'qSelected' } as const, '', { shape: 'qSelected-1' })
const qError = atom({ plugin: 'workstreams', key: 'qError' } as const, '', { shape: 'qError-1' })
const sched = atom({ plugin: 'workstreams', key: 'sched' } as const, [] as SchedJob[], { shape: 'sched-1' })
const timers = atom({ plugin: 'workstreams', key: 'timers' } as const, { refresh: true, ci: true, questions: true } as Record<string, boolean>, { shape: 'timers-1' })
const schedErr = atom({ plugin: 'workstreams', key: 'schedErr' } as const, '', { shape: 'schedErr-1' })
const TIMER_LABELS: Record<string, string> = { refresh: 'Workstreams refresh', ci: 'CI & PRs refresh', questions: 'Questions refresh' }

type Options = { trackerDb?: string; questionsDb?: string; recentHours?: number; ciCommand?: string; ciRepos?: string; ciRefreshSeconds?: number; reviewNotify?: boolean; reviewAgents?: string; agentKinds?: string }
let opts: Options = {}
let env: Record<string, string> = {}

const lastProgress: Record<string, number> = {}
const calls: Record<string, number> = {}
const seenPaths: Record<string, string[]> = {}
// Absolute or home-relative paths in a tool call's input; bin/ws.py keeps only those inside a git checkout.
const PATH_RE = /(?:~|\/(?:Users|home|workspace|workspaces|src|code|repos))\/[\w.@+-]+(?:\/[\w.@+-]+)*/g

let wsLine = ''
let ciLine = ''
let qLine = ''

async function setup($: any) {
  if (Object.keys(env).length) return
  const base = await $.process.hookEnv()
  env = { ...base }
  if (opts.trackerDb) env.WS_DB = opts.trackerDb
  if (opts.questionsDb) env.QS_DB = opts.questionsDb
  if (opts.ciRepos) env.CI_REPOS = opts.ciRepos
}

async function ws($: any, args: string[]) {
  await setup($)
  return $.process.run(['python3', '-I', `${$.plugin.root}/bin/ws.py`, ...args], { timeoutMs: 10000, env })
}

async function qs($: any, args: string[]) {
  await setup($)
  return $.process.run(['python3', '-I', `${$.plugin.root}/bin/qs.py`, ...args], { timeoutMs: 10000, env })
}

function showStatus($: any) {
  const line = [wsLine, ciLine, qLine].filter(Boolean).join(' · ')
  $.ui.status(line || undefined)
}

// Tab badges: a pane's tab label is its title, so an open pane is retitled when its count changes.
const titles: Record<string, string> = {}
const qSeen = new Set<string>()

async function badge($: any, id: string, base: string, mark: string, n: number) {
  const title = n > 0 ? `${base} ${mark}${n}` : base
  if (titles[id] === title) return
  const panes = (await $.ui.panes()) as readonly { id: string }[]
  if (!panes.some(x => x.id === id)) { titles[id] = ''; return }
  titles[id] = title
  await $.ui.open({ id, title }).catch(() => undefined)
}

function paneTitle(id: string, base: string) {
  return titles[id] || base
}

async function qRefresh($: any) {
  try {
    const r = await qs($, ['list', '--json'])
    if (r.exitCode !== 0) { await update($, qError, () => (r.stderr || 'qs list failed').slice(-200)); return }
    const list = JSON.parse(r.stdout || '[]') as Question[]
    await update($, questions, () => list)
    await update($, qError, () => '')
    const unseen = list.filter(q => q.status === 'open' && !qSeen.has(q.id)).length
    qLine = unseen ? `questions: ${unseen} new` : ''
    showStatus($)
    await badge($, Q_PANE, 'Open questions', '❗', unseen)
  } catch (err) {
    await update($, qError, () => String(err).slice(0, 200))
  }
}

async function qStage($: any, id: string, choice: string, note = '') {
  await qs($, ['stage', '--id', id, '--choice', choice, ...(note ? ['--note', note] : [])])
  await qRefresh($)
}

async function qSend($: any, acceptAll: boolean) {
  let list = await read($, questions)
  if (acceptAll) {
    for (const q of list) if (q.status === 'open' && q.recommended && !q.sensitive) await qs($, ['stage', '--id', q.id, '--choice', q.recommended])
    await qRefresh($)
    list = await read($, questions)
  }
  const staged = list.filter(q => q.status === 'staged')
  if (!staged.length) return
  const lines = staged.map(q => `- ${q.sensitive ? '[sensitive, chosen individually] ' : ''}${q.title} [${q.id}]: ${q.choice}${q.choice === q.recommended ? ' (recommended)' : ''}${q.note ? ` — ${q.note}` : ''}`)
  const text = `Answers from the Questions pane${acceptAll ? ' (accept all recommendations; security-sensitive items excluded)' : ''}:\n${lines.join('\n')}`
  await $.prompt.submit({ text, asUser: true })
  await qs($, ['sent', '--ids', staged.map(q => q.id).join(',')])
  await qRefresh($)
}

async function refresh($: any) {
  try {
    const mode = await read($, viewMode)
    const r = await ws($, mode === 'all' ? ['list', '--json', '--all'] : ['list', '--json', '--hours', mode === 'active' ? '0' : String(opts.recentHours ?? 6)])
    if (r.exitCode !== 0) {
      await update($, error, () => (r.stderr || 'ws list failed').slice(0, 200))
      return
    }
    const list = JSON.parse(r.stdout || '[]') as Workstream[]
    await update($, rows, () => list)
    await update($, error, () => '')
    const running = list.filter(w => w.status === 'running').length
    wsLine = running ? `workstreams: ${running} running` : ''
    showStatus($)
    wsAlerts($, list)
    await badge($, PANE, 'Workstreams', '⛔', list.filter(w => w.status === 'blocked' || w.status === 'failed').length)
  } catch (err) {
    await update($, error, () => String(err).slice(0, 200))
  }
}

// Delegate runs that finish land in "waiting · needs review"; tell the session at once (one message per batch,
// sent 10 s after the first so several finishing together arrive together). Transitions only: the first load
// is a baseline, and a row that appears already waiting does not notify.
const DEFAULT_REVIEW_AGENTS = 'Bob,Pi,Hermes,Paver'
let reviewOn = true
let reviewAgents = new Set(DEFAULT_REVIEW_AGENTS.split(','))

// Kinds that are running agents rather than work items; they get their own section in the pane.
const DEFAULT_AGENT_KINDS = 'subagent,bob,pi,hermes,paver,codex,gemini'
let agentKinds = new Set(DEFAULT_AGENT_KINDS.split(','))

// Automatic prompts are delivered only when the session is idle, and a busy session (scheduled prompts, the
// person's own messages) can leave several queued at once. Keep at most one in flight: anything raised while
// one is pending is held, de-duplicated, and sent as one combined prompt when the pending one is delivered
// (seen by this plugin's prompt.submit hook).
let notifyInFlight = false
let notifyHeld: string[] = []

function notify($: any, text: string) {
  if (notifyInFlight) {
    if (!notifyHeld.includes(text)) notifyHeld.push(text)
    return
  }
  notifyInFlight = true
  void $.prompt.submit({ text }).catch(() => { notifyInFlight = false })
}

function notifyDelivered($: any) {
  notifyInFlight = false
  if (!notifyHeld.length) return
  const held = notifyHeld
  notifyHeld = []
  const [first, ...rest] = held
  notify($, rest.length ? `Several updates from Workstreams (handle each):\n\n${held.join('\n\n')}` : first ?? '')
}

let reviewQueue: Workstream[] = []
let reviewFirstAt = 0
let wsPrev: Record<string, string> | null = null

function flushReviews($: any) {
  if (!reviewQueue.length || Date.now() - reviewFirstAt < 10000) return
  const items = reviewQueue
  reviewQueue = []
  reviewFirstAt = 0
  const lines = items.map(w => `- ${w.agent}: ${w.title} [${w.id}]`)
  notify($, `Delegate run${items.length === 1 ? '' : 's'} finished and need${items.length === 1 ? 's' : ''} review (Workstreams):\n${lines.join('\n')}\nReview each result, then mark it done in the tracker or follow up as needed.`)
}

function wsAlerts($: any, list: Workstream[]) {
  const now: Record<string, string> = {}
  for (const w of list) now[w.id] = w.status
  if (wsPrev) {
    for (const w of list) {
      const before = wsPrev[w.id]
      if (before === w.status) continue
      if (reviewOn && reviewAgents.has(w.agent) && w.status === 'waiting' && w.detail.startsWith('needs review') && before !== undefined) {
        if (!reviewQueue.length) reviewFirstAt = Date.now()
        reviewQueue.push(w)
      }
    }
  }
  wsPrev = now
  flushReviews($)
}

async function ciRefresh($: any) {
  if (await read($, ciBusy)) return
  await update($, ciBusy, () => true)
  try {
    await setup($)
    const cmd = opts.ciCommand?.trim() || `python3 -I "${$.plugin.root}/bin/ci_github.py"`
    const r = await $.process.run(['sh', '-c', cmd], { timeoutMs: 120000, env })
    if (r.exitCode === 0 && r.stdout) {
      const snap = JSON.parse(r.stdout) as CiSnap
      await update($, ci, () => ({ ...ciEmpty, ...snap }))
      const red = snap.prs.filter(p => p.ci === 'red').length
      const building = snap.prs.filter(p => p.ci === 'building').length
        + snap.runs.filter(x => x.status === 'running' || x.status === 'pending' || x.status === 'queued').length
      ciLine = `CI: ${building} running · ${red} red`
      showStatus($)
      await badge($, CI_PANE, 'CI & PRs', '✗', red)
    } else {
      await update($, ci, cur => ({ ...cur, errors: [(r.stderr || 'CI command failed').slice(-200)] }))
    }
  } catch (err) {
    await update($, ci, cur => ({ ...cur, errors: [String(err).slice(0, 200)] }))
  } finally {
    await update($, ciBusy, () => false)
  }
}

async function timerOn($: any, name: string) {
  const t = await read($, timers)
  return t[name] !== false
}

type StoredJob = { cron: string; prompt: string; recurring: boolean; humanSchedule: string }

async function schedRefresh($: any) {
  try {
    const r = await $.tool.call({ tool: 'CronList' })
    const live = ((r?.result?.jobs ?? []) as any[]).map(j => ({ id: j.id, cron: j.cron, humanSchedule: j.humanSchedule, prompt: j.prompt, recurring: j.recurring !== false, nextFireAt: j.nextFireAt ?? 0, enabled: true }))
    const off = ((await $.store.get('disabledCrons')) ?? {}) as Record<string, StoredJob>
    const disabled = Object.entries(off).map(([id, j]) => ({ id, cron: j.cron, humanSchedule: j.humanSchedule, prompt: j.prompt, recurring: j.recurring, nextFireAt: 0, enabled: false }))
    await update($, sched, () => [...live, ...disabled])
    await update($, schedErr, () => '')
  } catch (err) {
    await update($, schedErr, () => String(err).slice(0, 200))
  }
}

async function schedToggle($: any, job: SchedJob) {
  const off = ((await $.store.get('disabledCrons')) ?? {}) as Record<string, StoredJob>
  try {
    if (job.enabled) {
      off[job.id] = { cron: job.cron, prompt: job.prompt, recurring: job.recurring, humanSchedule: job.humanSchedule }
      await $.store.set('disabledCrons', off)
      await $.tool.call({ tool: 'CronDelete', id: job.id })
    } else {
      await $.tool.call({ tool: 'CronCreate', cron: job.cron, prompt: job.prompt, recurring: job.recurring })
      delete off[job.id]
      await $.store.set('disabledCrons', off)
    }
  } catch (err) {
    await update($, schedErr, () => String(err).slice(0, 200))
  }
  await schedRefresh($)
}

function mark(s: string) {
  return s === 'running' ? '▶' : s === 'done' ? '✓' : s === 'failed' ? '✗' : s === 'blocked' ? '⛔' : s === 'waiting' ? '…' : '·'
}

function ciMark(s: string) {
  return s === 'green' || s === 'succeeded' ? '✓' : s === 'red' || s === 'failed' || s === 'error' ? '✗'
    : s === 'building' || s === 'running' ? '▶' : s === 'cancelled' || s === 'cancelling' ? '⊘' : s === 'REBASE NEEDED' ? '↻' : '·'
}

function ciColor(s: string) {
  return s === 'green' || s === 'succeeded' ? 'green' : s === 'red' || s === 'failed' || s === 'error' ? 'red'
    : s === 'building' || s === 'running' ? 'cyan' : s === 'REBASE NEEDED' ? 'yellow' : undefined
}

const PR_ORDER: Record<string, number> = { building: 0, red: 1, 'REBASE NEEDED': 2, green: 3, queued: 4 }

// Known agents get a colour; any other name is drawn plain.
const AGENT_COLORS: Record<string, string> = { Claude: 'magenta', Bob: 'blue', Pi: 'green', Paver: 'yellow', Hermes: '#D4AF37', Codex: 'cyan', Gemini: 'cyan' }

function when(t: number) {
  const d = new Date(t * 1000)
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

function age(t: number) {
  const m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60))
  return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`
}

function dur(sec: number) {
  const m = Math.round(sec / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

function short(p: string) {
  return p.replace(/^\/(?:Users|home)\/[\w.-]+/, '~')
}

export const register: Register = (on, options) => {
  opts = (options ?? {}) as Options
  reviewOn = opts.reviewNotify !== false
  reviewAgents = new Set((opts.reviewAgents ?? DEFAULT_REVIEW_AGENTS).split(',').map(s => s.trim()).filter(Boolean))
  agentKinds = new Set((opts.agentKinds ?? DEFAULT_AGENT_KINDS).split(',').map(s => s.trim().toLowerCase()).filter(Boolean))

  // This plugin's own automatic prompt being delivered: release the next held one (see notify).
  on('prompt.submit', async ($, e, next) => {
    const o = (e as any).origin
    if (o?.kind === 'plugin' && o?.name === 'workstreams' && !(e as any).asUser) notifyDelivered($)
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'workstreams', description: 'Show in-flight workstreams in a pane' })
    await $.command.register({ name: 'ci', description: 'Show pull requests and CI runs in a pane' })
    await $.command.register({ name: 'questions', description: 'Open questions with options and recommendations; answer by clicking' })
    await refresh($)
    $.clock.every(REFRESH_MS, () => { void timerOn($, 'refresh').then(enabled => { if (enabled) void refresh($) }) })
    void ciRefresh($)
    $.clock.every(Math.max(15, opts.ciRefreshSeconds ?? 60) * 1000, () => { void timerOn($, 'ci').then(enabled => { if (enabled) void ciRefresh($) }) })
    void qRefresh($)
    $.clock.every(REFRESH_MS, () => { void timerOn($, 'questions').then(enabled => { if (enabled) void qRefresh($) }) })
    await $.command.register({ name: 'schedules', description: 'Scheduled jobs and plugin timers; enable or disable each' })
    $.clock.every(30000, () => { void schedRefresh($) })
    return started
  })

  on('command.run', { command: 'workstreams' }, async $ => {
    await $.ui.open({ id: PANE, title: paneTitle(PANE, 'Workstreams') })
    await refresh($)
    return { text: 'Workstreams pane opened.' }
  })

  on('command.run', { command: 'ci' }, async $ => {
    await $.ui.open({ id: CI_PANE, title: paneTitle(CI_PANE, 'CI & PRs') })
    void ciRefresh($)
    return { text: 'CI pane opened.' }
  })

  on('command.run', { command: 'questions' }, async $ => {
    await $.ui.open({ id: Q_PANE, title: paneTitle(Q_PANE, 'Open questions') })
    await qRefresh($)
    return { text: 'Questions pane opened.' }
  })

  on('command.run', { command: 'schedules' }, async $ => {
    await $.ui.open({ id: S_PANE, title: 'Schedules' })
    await schedRefresh($)
    return { text: 'Schedules pane opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: S_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const jobs = await read($, sched)
    const t = await read($, timers)
    const err = await read($, schedErr)
    const at = (ms: number) => ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '-'
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text dimColor>{jobs.filter(j => j.enabled).length} scheduled jobs on · {Object.keys(TIMER_LABELS).filter(k => t[k] !== false).length} timers on</Text>
          <Button plain hotkey="r" key="s-refresh" onPress={() => { void schedRefresh($) }}>refresh</Button>
        </Box>
        {err !== '' && <Text color="red">{err}</Text>}
        <Text bold>Scheduled jobs (this session)</Text>
        {jobs.length === 0 && <Text dimColor>none</Text>}
        {jobs.map(j => (
          <Box flexDirection="column">
            <Button plain key={`job:${j.id}`} onPress={() => { void schedToggle($, j) }}>
              <Text dimColor={!j.enabled}>{j.enabled ? '● on ' : '○ off'} {j.humanSchedule} · next {j.enabled ? at(j.nextFireAt) : '-'} · {j.prompt.replace(/\s+/g, ' ').slice(0, 60)}</Text>
            </Button>
          </Box>
        ))}
        <Text bold>Plugin timers</Text>
        {Object.keys(TIMER_LABELS).map(k => (
          <Button plain key={`timer:${k}`} onPress={() => { void update($, timers, cur => ({ ...cur, [k]: cur[k] === false })) }}>
            <Text dimColor={t[k] === false}>{t[k] === false ? '○ off' : '● on '} {TIMER_LABELS[k]}</Text>
          </Button>
        ))}
        <Text dimColor>Press a row to switch it. Disabling a job saves its definition; enabling recreates it (new id).</Text>
      </Box>
    )
  })

  // Claude subagents: recorded when they start and when they report back.
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.agentId) {
      await ws($, ['upsert', '--id', `agent:${started.agentId}`, '--kind', 'subagent', '--agent', 'Claude', '--status', 'running',
        '--title', e.description || 'subagent', '--owner', e.subagentType || 'claude']).catch(() => undefined)
      void refresh($)
    }
    return started
  })

  // Mid-run progress and worktrees for Claude subagents, from their tool calls (at most one write per 20 s each).
  on('tool.call', async ($, e, next) => {
    const id = (e as any).agentId as string | undefined
    if (id) {
      const input = (e as any).input ?? {}
      const text = [input.command, input.file_path, input.path, input.cwd].filter(Boolean).join(' ')
      const found = Array.from(new Set(text.match(PATH_RE) ?? [])).filter(p => !(seenPaths[id] ?? []).includes(p))
      if (found.length) {
        seenPaths[id] = [...(seenPaths[id] ?? []), ...found].slice(-40)
        void ws($, ['upsert', '--id', `agent:${id}`, '--kind', 'subagent', '--agent', 'Claude', ...found.flatMap(p => ['--workspace', p])])
          .catch(() => undefined)
      }
      calls[id] = (calls[id] ?? 0) + 1
      const now = Date.now()
      if (now - (lastProgress[id] ?? 0) > 20000) {
        lastProgress[id] = now
        const arg = String(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.description ?? '')
          .replace(/\s+/g, ' ')
          .replace(/(api[_-]?key|token|secret|password|bearer)\s*[=:]\s*\S+/gi, '$1=…')
          .slice(0, 60)
        void ws($, ['upsert', '--id', `agent:${id}`, '--kind', 'subagent', '--agent', 'Claude',
          '--detail', `last ${e.tool}${arg ? `: ${arg}` : ''} · ${calls[id]} tool calls`]).catch(() => undefined)
      }
    }
    return next(e)
  })

  on('agent.report', async ($, e, next) => {
    const reported = await next(e)
    const status = e.status === 'completed' ? 'done' : e.status === 'failed' ? 'failed' : 'cancelled'
    const firstLine = (e.text || '').split('\n').find(l => l.trim()) || ''
    await ws($, ['done', '--id', `agent:${e.agentId}`, '--status', status, '--detail', firstLine.slice(0, 160)]).catch(() => undefined)
    void refresh($)
    return reported
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const list = await read($, rows)
    const err = await read($, error)
    const sel = await read($, selected)
    const view = await read($, viewMode)
    const all = view === 'all'
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 6)
    const running = list.filter(w => w.status === 'running').length
    const waiting = list.filter(w => w.status === 'waiting' || w.status === 'blocked').length
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text dimColor>{running} running · {waiting} waiting · {list.length} shown</Text>
          <Button plain hotkey="a" key="toggle-all" onPress={() => { void update($, viewMode, v => NEXT_VIEW[v] ?? 'recent').then(() => refresh($)) }}>
            {`view: ${view} (a: ${NEXT_VIEW[view] ?? 'recent'})`}
          </Button>
          <Button plain hotkey="r" key="refresh" onPress={() => { void refresh($) }}>refresh</Button>
        </Box>
        {err !== '' && <Text color="red">{err}</Text>}
        {list.length === 0 && err === '' && <Text dimColor>{view === 'active' ? 'Nothing active.' : `No workstreams${all ? '' : ` in the last ${opts.recentHours ?? 6} hours`}.`}</Text>}
        {(() => {
          const agents = list.filter(w => agentKinds.has(w.kind))
          const items = list.filter(w => !agentKinds.has(w.kind))
          const show = (w: Workstream) => (
          <Box flexDirection="column">
            <Button plain key={`ws:${w.id}`} onPress={() => { void update($, selected, cur => (cur === w.id ? '' : w.id)) }}>
              <Text bold={w.status === 'running'} dimColor={w.status === 'done' || w.status === 'cancelled'}>
                {sel === w.id ? '▾' : '▸'} {mark(w.status)} <Text color={AGENT_COLORS[w.agent]}>{(w.agent || '?').padEnd(6)}</Text> {w.kind.padEnd(8)} {w.title.slice(0, 40)} · {agentKinds.has(w.kind) ? (w.status === 'running' ? `running ${age(w.created)}` : `${age(w.updated)} ago`) : `updated ${age(w.updated)} ago`}
              </Text>
            </Button>
            {sel === w.id ? (
              <Box flexDirection="column" paddingLeft={4}>
                <Text>{w.title}</Text>
                <Text dimColor>agent {w.agent || '-'} · status {w.status} · owner {w.owner || '-'} · kind {w.kind}</Text>
                <Text dimColor>started {when(w.created)} · updated {when(w.updated)}</Text>
                {w.detail !== '' && <Text>{w.detail}</Text>}
                {w.parent !== '' && <Text dimColor>parent {w.parent}</Text>}
                {(w.workspaces ?? []).map(sp => (
                  <Text dimColor>worktree {short(sp.path)}{sp.branch ? ` (${sp.branch})` : ''}</Text>
                ))}
                {w.links.map(l => (l.startsWith('http') ? <Link href={l} /> : <Text dimColor>{l}</Text>))}
                <Text dimColor>id {w.id}</Text>
              </Box>
            ) : (
              w.detail !== '' && w.status !== 'done' && <Text dimColor>{'     '}{w.detail.slice(0, 70)}</Text>
            )}
          </Box>
          )
          const nA = Math.min(agents.length, Math.max(3, Math.ceil(room * 0.5)))
          return [
            <Text bold>Agents ({agents.length})</Text>,
            ...agents.slice(0, nA).map(show),
            <Text bold>Work items ({items.length})</Text>,
            ...items.slice(0, Math.max(2, room - nA - 2)).map(show),
          ]
        })()}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: CI_PANE }, async ($, e) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const snap = await read($, ci)
    const sel = await read($, ciSelected)
    const allPrs = await read($, ciAllPrs)
    const busy = await read($, ciBusy)
    const prs = [...snap.prs]
      .filter(p => allPrs || p.ci !== 'queued')
      .sort((a, b) => (PR_ORDER[a.ci] ?? 9) - (PR_ORDER[b.ci] ?? 9) || b.number - a.number)
    const room = Math.max(4, (e.viewport?.rows ?? 30) - 8)
    const prRoom = Math.min(prs.length, Math.ceil(room * 0.55))
    const runs = snap.runs.slice(0, Math.max(3, room - prRoom))
    const toggle = (id: string) => () => { void update($, ciSelected, cur => (cur === id ? '' : id)) }
    const prKey = (p: CiPr) => `pr:${p.repo ?? ''}#${p.number}`
    const prRow = (p: CiPr) => (
      <Box flexDirection="column">
        <Button plain key={prKey(p)} onPress={toggle(prKey(p))}>
          <Text dimColor={p.draft}>
            {sel === prKey(p) ? '▾' : '▸'} <Text color={ciColor(p.ci)}>{ciMark(p.ci)} {p.ci.padEnd(8).slice(0, 8)}</Text> {p.repo ? `${p.repo.split('/').pop()}` : ''}#{p.number} {p.title.slice(0, 48)}
            {p.batch ? ` [batch #${p.batch}]` : ''}
          </Text>
        </Button>
        {sel === prKey(p) && (
          <Box flexDirection="column" paddingLeft={4}>
            <Text>{p.title}</Text>
            <Text dimColor>
              head {p.sha}{p.has_main === null ? '' : p.has_main ? ' · has main' : ` · behind main by ${p.behind}`}
              {p.mergeable ? ` · ${p.mergeable.toLowerCase()}` : ''} · opened {dur(p.age)} ago{p.draft ? ' · draft' : ''}
            </Text>
            {p.detail !== '' && <Text dimColor>{p.detail}</Text>}
            {p.failing.length > 0 && <Text color="red">failing: {p.failing.join(', ')}</Text>}
            {p.url !== '' && <Link href={p.url} />}
          </Box>
        )}
      </Box>
    )
    const runRow = (x: CiRun) => (
      <Box flexDirection="column">
        <Button plain key={`run:${x.id}`} onPress={toggle(`run:${x.id}`)}>
          <Text>
            {sel === `run:${x.id}` ? '▾' : '▸'} <Text color={ciColor(x.status)}>{ciMark(x.status)}</Text> {x.pipeline.padEnd(28).slice(0, 28)} {x.pr ? `#${x.pr}`.padEnd(6) : (x.rev || '').padEnd(6).slice(0, 6)} {dur(x.seconds).padStart(5)} · {age(x.created)} ago
          </Text>
        </Button>
        {sel === `run:${x.id}` && (
          <Box flexDirection="column" paddingLeft={4}>
            <Text dimColor>{x.status} · {x.trigger} · run {x.id}{x.rev ? ` · rev ${x.rev}` : ''}{x.branch ? ` · ${x.branch}` : ''}</Text>
            {x.url !== '' && <Link href={x.url} label="open run" />}
          </Box>
        )}
      </Box>
    )
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text dimColor>{snap.main ? `main ${snap.main} · ` : ''}{snap.generated ? `as of ${age(snap.generated)} ago` : 'loading'}{busy ? ' · refreshing…' : ''}</Text>
          <Button plain hotkey="q" key="ci-queued" onPress={() => { void update($, ciAllPrs, v => !v) }}>{allPrs ? 'hide queued' : 'show queued'}</Button>
          <Button plain hotkey="r" key="ci-refresh" onPress={() => { void ciRefresh($) }}>refresh</Button>
        </Box>
        {snap.errors.map(m => <Text color="red">{m}</Text>)}
        <Text bold>Pull requests ({prs.length}{allPrs ? '' : ` of ${snap.prs.length}; no-CI-yet hidden`})</Text>
        {prs.slice(0, prRoom).map(prRow)}
        <Text bold>CI runs</Text>
        {runs.length === 0 && <Text dimColor>none</Text>}
        {runs.map(runRow)}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: Q_PANE }, async ($, e) => {
    const { Box, Text, Button, Link, Input } = $.ui.resolve(e)
    const list = await read($, questions)
    const sel = await read($, qSelected)
    const err = await read($, qError)
    if ((e.props as any)?.isFocused || sel) {
      const before = qSeen.size
      for (const q of list) if ((e.props as any)?.isFocused || q.id === sel) qSeen.add(q.id)
      if (qSeen.size !== before) void qRefresh($)
    }
    const open = list.filter(q => q.status === 'open').length
    const staged = list.filter(q => q.status === 'staged').length
    const withRec = list.filter(q => q.status === 'open' && q.recommended && !q.sensitive).length
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text dimColor>{open} open · {staged} staged</Text>
          <Button plain hotkey="s" key="q-send" onPress={() => { void qSend($, false) }}>{`send ${staged} answer${staged === 1 ? '' : 's'}`}</Button>
          <Button plain hotkey="a" key="q-accept-all" onPress={() => { void qSend($, true) }}>{`accept all recommendations (${withRec})`}</Button>
          <Button plain hotkey="r" key="q-refresh" onPress={() => { void qRefresh($) }}>refresh</Button>
        </Box>
        {err !== '' && <Text color="red">{err}</Text>}
        {list.length === 0 && <Text dimColor>No open questions.</Text>}
        {list.map(q => (
          <Box flexDirection="column">
            <Button plain key={`q:${q.id}`} onPress={() => { void update($, qSelected, cur => (cur === q.id ? '' : q.id)) }}>
              <Text bold={q.status === 'open'}>
                {sel === q.id ? '▾' : '▸'} {q.status === 'staged' ? <Text color="green">● {q.choice}</Text> : qSeen.has(q.id) ? <Text color="yellow">?</Text> : <Text color="red" bold>!</Text>} {q.title.slice(0, 60)}
                {q.sensitive ? <Text color="red"> 🔒</Text> : ''}
                {q.status === 'open' && q.recommended ? <Text dimColor> · rec: {q.recommended}</Text> : ''}
              </Text>
            </Button>
            {sel === q.id && (
              <Box flexDirection="column" paddingLeft={3}>
                {q.sensitive && <Text color="red">Security-sensitive: choose individually; "accept all" skips this.</Text>}
                {q.context !== '' && <Text>{q.context}</Text>}
                {q.workstream !== '' && <Text dimColor>workstream {q.workstream}</Text>}
                {q.links.map(l => <Link href={l} />)}
                {q.options.map(o => (
                  <Box flexDirection="column" marginTop={1}>
                    <Button key={`q:${q.id}:${o.label}`} variant={o.label === q.recommended ? 'primary' : undefined}
                      onPress={() => { void qStage($, q.id, o.label) }}>
                      {`${q.choice === o.label ? '● ' : ''}${o.label}${o.label === q.recommended ? '  ★ recommended' : ''}`}
                    </Button>
                    {o.summary && <Text>  {o.summary}</Text>}
                    {(o.pros ?? []).map(p => <Text color="green">  + {p}</Text>)}
                    {(o.cons ?? []).map(c => <Text color="red">  − {c}</Text>)}
                  </Box>
                ))}
                <Box marginTop={1}>
                  <Input key={`q:${q.id}:other`} placeholder="Other answer or a note…" submitLabel="stage"
                    onSubmit={v => { if (v.trim()) void qStage($, q.id, 'Other', v.trim()) }} />
                </Box>
                {q.status === 'staged' && (
                  <Button plain key={`q:${q.id}:unstage`} onPress={() => { void qs($, ['unstage', '--id', q.id]).then(() => qRefresh($)) }}>clear my choice</Button>
                )}
                <Text dimColor>id {q.id}</Text>
              </Box>
            )}
          </Box>
        ))}
      </Box>
    )
  })
}
