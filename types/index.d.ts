export type Workstream = {
  id: string
  title: string
  kind: string
  owner: string
  status: string
  detail: string
  links: string[]
  parent: string
  created: number
  updated: number
  agent: string
  workspaces: { path: string; branch: string }[]
}

export type CiPr = {
  repo?: string
  number: number
  title: string
  draft: boolean
  sha: string
  ci: string
  failing: string[]
  detail: string
  run_id: string | null
  behind: number
  has_main: boolean | null
  mergeable: string
  batch: number | null
  age: number
  url: string
}

export type CiRun = {
  pipeline: string
  id: string
  status: string
  trigger: string
  poll: boolean
  pr: string
  rev: string
  branch: string
  created: number
  seconds: number
  url: string
}

export type CiSnap = { generated: number; main: string; prs: CiPr[]; runs: CiRun[]; errors: string[] }

export type QOption = { label: string; summary?: string; pros?: string[]; cons?: string[] }

export type Question = {
  id: string
  title: string
  context: string
  options: QOption[]
  recommended: string
  links: string[]
  workstream: string
  status: string
  choice: string
  note: string
  created: number
  updated: number
  sensitive: boolean
}

export type SchedJob = {
  id: string
  cron: string
  humanSchedule: string
  prompt: string
  recurring: boolean
  nextFireAt: number
  enabled: boolean
}

declare module 'claude-code' {
  interface PluginState {
    workstreams: {
      rows: Shaped<Workstream[]>
      error: Shaped<string>
      selected: Shaped<string>
      showAll: Shaped<boolean>
      viewMode: Shaped<string>
      ci: Shaped<CiSnap>
      ciSelected: Shaped<string>
      ciAllPrs: Shaped<boolean>
      ciBusy: Shaped<boolean>
      questions: Shaped<Question[]>
      qSelected: Shaped<string>
      qError: Shaped<string>
      sched: Shaped<SchedJob[]>
      timers: Shaped<Record<string, boolean>>
      schedErr: Shaped<string>
    }
  }
}
