import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { CiPr, CiRun, CiSnap, Workstream } from '../types'

// Two panes beside the chat:
//   Workstreams (/workstreams): a SQLite tracker (bin/ws.py). Claude subagents are added automatically, with
//     mid-run progress and the git worktrees they touch; anything else (other local agents, PRs, releases)
//     writes to it with `ws.py upsert`.
//   CI & PRs (/ci): open pull requests and recent CI runs from a command that prints one JSON snapshot
//     (default: bin/ci_github.py through the GitHub CLI; any other CI through the ciCommand option).
const PANE = 'workstreams'
const CI_PANE = 'ci'
const REFRESH_MS = 5000

const rows = atom({ plugin: 'workstreams', key: 'rows' } as const, [], { shape: 'rows-1' })
const error = atom({ plugin: 'workstreams', key: 'error' } as const, '', { shape: 'error-1' })
const selected = atom({ plugin: 'workstreams', key: 'selected' } as const, '', { shape: 'selected-1' })
const showAll = atom({ plugin: 'workstreams', key: 'showAll' } as const, false, { shape: 'showAll-1' })
const ciEmpty: CiSnap = { generated: 0, main: '', prs: [], runs: [], errors: [] }
const ci = atom({ plugin: 'workstreams', key: 'ci' } as const, ciEmpty, { shape: 'ci-1' })
const ciSelected = atom({ plugin: 'workstreams', key: 'ciSelected' } as const, '', { shape: 'ciSelected-1' })
const ciAllPrs = atom({ plugin: 'workstreams', key: 'ciAllPrs' } as const, false, { shape: 'ciAllPrs-1' })
const ciBusy = atom({ plugin: 'workstreams', key: 'ciBusy' } as const, false, { shape: 'ciBusy-1' })

type Options = { trackerDb?: string; recentHours?: number; ciCommand?: string; ciRepos?: string; ciRefreshSeconds?: number }
let opts: Options = {}
let env: Record<string, string> = {}

const lastProgress: Record<string, number> = {}
const calls: Record<string, number> = {}
const seenPaths: Record<string, string[]> = {}
// Absolute or home-relative paths in a tool call's input; bin/ws.py keeps only those inside a git checkout.
const PATH_RE = /(?:~|\/(?:Users|home|workspace|workspaces|src|code|repos))\/[\w.@+-]+(?:\/[\w.@+-]+)*/g

let wsLine = ''
let ciLine = ''

async function setup($: any) {
  if (Object.keys(env).length) return
  const base = await $.process.hookEnv()
  env = { ...base }
  if (opts.trackerDb) env.WS_DB = opts.trackerDb
  if (opts.ciRepos) env.CI_REPOS = opts.ciRepos
}

async function ws($: any, args: string[]) {
  await setup($)
  return $.process.run(['python3', '-I', `${$.plugin.root}/bin/ws.py`, ...args], { timeoutMs: 10000, env })
}

function showStatus($: any) {
  const line = [wsLine, ciLine].filter(Boolean).join(' · ')
  $.ui.status(line || undefined)
}

async function refresh($: any) {
  try {
    const all = await read($, showAll)
    const r = await ws($, all ? ['list', '--json', '--all'] : ['list', '--json', '--hours', String(opts.recentHours ?? 6)])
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
  } catch (err) {
    await update($, error, () => String(err).slice(0, 200))
  }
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
    } else {
      await update($, ci, cur => ({ ...cur, errors: [(r.stderr || 'CI command failed').slice(-200)] }))
    }
  } catch (err) {
    await update($, ci, cur => ({ ...cur, errors: [String(err).slice(0, 200)] }))
  } finally {
    await update($, ciBusy, () => false)
  }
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
const AGENT_COLORS: Record<string, string> = { Claude: 'magenta', Bob: 'blue', Pi: 'green', Paver: 'yellow', Codex: 'cyan', Gemini: 'cyan' }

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

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'workstreams', description: 'Show in-flight workstreams in a pane' })
    await $.command.register({ name: 'ci', description: 'Show pull requests and CI runs in a pane' })
    await refresh($)
    $.clock.every(REFRESH_MS, () => refresh($))
    void ciRefresh($)
    $.clock.every(Math.max(15, opts.ciRefreshSeconds ?? 60) * 1000, () => ciRefresh($))
    return started
  })

  on('command.run', { command: 'workstreams' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Workstreams' })
    await refresh($)
    return { text: 'Workstreams pane opened.' }
  })

  on('command.run', { command: 'ci' }, async $ => {
    await $.ui.open({ id: CI_PANE, title: 'CI & PRs' })
    void ciRefresh($)
    return { text: 'CI pane opened.' }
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
    const all = await read($, showAll)
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 6)
    const running = list.filter(w => w.status === 'running').length
    const waiting = list.filter(w => w.status === 'waiting' || w.status === 'blocked').length
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text dimColor>{running} running · {waiting} waiting · {list.length} shown</Text>
          <Button plain hotkey="a" key="toggle-all" onPress={() => { void update($, showAll, v => !v).then(() => refresh($)) }}>
            {all ? 'recent only' : 'show all'}
          </Button>
          <Button plain hotkey="r" key="refresh" onPress={() => { void refresh($) }}>refresh</Button>
        </Box>
        {err !== '' && <Text color="red">{err}</Text>}
        {list.length === 0 && err === '' && <Text dimColor>No workstreams{all ? '' : ` in the last ${opts.recentHours ?? 6} hours`}.</Text>}
        {list.slice(0, room).map(w => (
          <Box flexDirection="column">
            <Button plain key={`ws:${w.id}`} onPress={() => { void update($, selected, cur => (cur === w.id ? '' : w.id)) }}>
              <Text bold={w.status === 'running'} dimColor={w.status === 'done' || w.status === 'cancelled'}>
                {sel === w.id ? '▾' : '▸'} {mark(w.status)} <Text color={AGENT_COLORS[w.agent]}>{(w.agent || '?').padEnd(6)}</Text> {w.kind.padEnd(8)} {w.title.slice(0, 40)} · {age(w.updated)}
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
        ))}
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
}
