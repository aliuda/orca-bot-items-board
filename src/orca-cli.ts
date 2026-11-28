// Read-only access to Orca's bot items through the `orca` CLI. Everything runs through an
// injectable CliRunner so tests never spawn a process; the default runner uses execFile (no
// shell), a bounded timeout and a bounded output buffer.
import { tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import {
  emptyCounts,
  isItemStatus,
  type BotInfo,
  type Counts,
  type Decision,
  type ItemDetail,
  type ItemEvent,
  type ItemQuestion,
  type ItemStatus,
  type ItemSummary,
  type ItemWorker
} from './types'
import { clipMarkdown } from './markdown'

export interface CliResult {
  stdout: string
  stderr: string
  /** Null when the process could not start or was killed. */
  exitCode: number | null
  /** Set when the process failed to start, timed out or overflowed its buffer. */
  spawnError?: string
}

export type CliRunner = (args: readonly string[], options?: { signal?: AbortSignal }) => Promise<CliResult>

export class OrcaCliError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
  }
}

export const DEFAULT_CLI_TIMEOUT_MS = 20_000
export const DEFAULT_CLI_MAX_BUFFER = 32 * 1024 * 1024
export const ITEM_PAGE_LIMIT = 100
export const MAX_ITEM_PAGES = 10
export const MAC_APP_CLI_PATH = '/Applications/Orca.app/Contents/Resources/bin/orca'

const TITLE_MAX = 300
const DECISION_TEXT_MAX = 500
const NOTE_MAX = 600
const EVENT_TEXT_MAX = 8_000
const LONG_TEXT_MAX = 12_000
const DETAIL_EVENTS_MAX = 25

export interface CliPathContext {
  platform?: string
  execPath?: string
}

/** Setting, environment override, platform app bundles, Windows PATH, then bare `orca`. */
export async function resolveCliPath(
  override: string,
  env: Record<string, string | undefined>,
  isExecutable: (path: string) => Promise<boolean>,
  context: CliPathContext = {}
): Promise<string> {
  const trimmed = override.trim()
  if (trimmed) return trimmed
  const fromEnv = env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return fromEnv
  const platform = context.platform ?? process.platform
  const execPath = context.execPath ?? process.execPath
  const candidates: string[] = []
  if (platform === 'win32') {
    if (execPath) {
      candidates.push(win32.join(win32.dirname(execPath), 'resources', 'bin', 'orca.exe'))
      // A worker may itself live below resources (for example resources/node/node.exe).
      let dir = win32.dirname(execPath)
      while (win32.dirname(dir) !== dir) {
        if (win32.basename(dir).toLowerCase() === 'resources') {
          candidates.push(win32.join(dir, 'bin', 'orca.exe'))
          break
        }
        dir = win32.dirname(dir)
      }
    }
    if (env.LOCALAPPDATA) {
      candidates.push(win32.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    }
    if (env.ProgramFiles) {
      candidates.push(win32.join(env.ProgramFiles, 'orca', 'resources', 'bin', 'orca.exe'))
    }
  } else if (platform === 'darwin') {
    const bundle = execPath.match(/^(.*\.app\/Contents)\/.+$/)
    if (bundle) candidates.push(posix.join(bundle[1]!, 'Resources', 'bin', 'orca'))
    candidates.push(MAC_APP_CLI_PATH)
  } else if (platform === 'linux' && execPath) {
    candidates.push(posix.join(posix.dirname(execPath), 'resources', 'bin', 'orca'))
  }
  for (const candidate of new Set(candidates)) {
    if (await isExecutable(candidate)) return candidate
  }
  if (platform === 'win32') {
    const pathCandidates = (env.PATH ?? env.Path ?? '').split(';').flatMap((entry) => {
      const dir = entry.trim().replace(/^"(.*)"$/, '$1')
      // Relative/empty PATH entries reintroduce the app's current-directory lookup.
      return dir && win32.isAbsolute(dir) ? [win32.join(dir, 'orca.exe')] : []
    })
    const bundled = (path: string): boolean => /\\resources\\bin\\orca\.exe$/i.test(path)
    for (const candidate of pathCandidates.filter(bundled)) {
      if (await isExecutable(candidate)) return candidate
    }
    for (const candidate of pathCandidates.filter((path) => !bundled(path))) {
      // Windows filenames ignore case: Orca.exe here is the Electron GUI, not the CLI.
      if (execPath && win32.normalize(candidate).toLowerCase() === win32.normalize(execPath).toLowerCase()) continue
      if (await isExecutable(win32.join(win32.dirname(candidate), 'resources', 'bin', 'orca.exe'))) continue
      if (await isExecutable(candidate)) return candidate
    }
  }
  return 'orca'
}

export interface ExecFileLike {
  (
    file: string,
    args: readonly string[],
    options: {
      timeout: number
      maxBuffer: number
      encoding: 'utf8'
      windowsHide: boolean
      env: Record<string, string | undefined>
      cwd: string
      signal?: AbortSignal
    },
    callback: (
      error: (Error & { code?: string | number | null; killed?: boolean }) | null,
      stdout: string,
      stderr: string
    ) => void
  ): unknown
}

/** The production runner: execFile with no shell, so arguments are never interpreted. */
export function createExecFileRunner(
  execFile: ExecFileLike,
  cliPath: () => Promise<string>,
  options: { timeoutMs?: number; maxBuffer?: number } = {}
): CliRunner {
  const timeout = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  const maxBuffer = options.maxBuffer ?? DEFAULT_CLI_MAX_BUFFER
  return async (args, runOptions) => {
    const file = await cliPath()
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    return new Promise<CliResult>((resolve) => {
      execFile(
        file,
        args,
        { timeout, maxBuffer, encoding: 'utf8', windowsHide: true, env, cwd: tmpdir(), signal: runOptions?.signal },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
            return
          }
          const code = error.code
          if (typeof code === 'number') {
            // The CLI ran and exited non-zero: its --json envelope explains why.
            resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: code })
            return
          }
          const reason = error.killed
            ? `timed out after ${Math.round(timeout / 1000)}s`
            : code === 'ENOENT'
              ? `Orca CLI not found at "${file}"`
              : code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                ? 'output exceeded the buffer limit'
                : code === 'ABORT_ERR'
                  ? 'cancelled'
                  : error.message || String(code ?? 'unknown error')
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: null, spawnError: reason })
        }
      )
    })
  }
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.slice(0, 300) ?? ''
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/** Runs a `--json` CLI command and returns its `result`, or throws OrcaCliError. */
export async function runJson(runner: CliRunner, args: readonly string[], signal?: AbortSignal): Promise<unknown> {
  const fullArgs = args.includes('--json') ? args : [...args, '--json']
  const label = `orca ${args.slice(0, 3).join(' ')}`
  let out: CliResult
  try {
    out = await runner(fullArgs, { signal })
  } catch (err) {
    throw new OrcaCliError('spawn_failed', `${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (out.spawnError) throw new OrcaCliError('spawn_failed', `${label}: ${out.spawnError}`)
  const envelope = tryParseJson(out.stdout)
  if (isRecord(envelope)) {
    if (envelope.ok === false) {
      const error = isRecord(envelope.error) ? envelope.error : {}
      const code = str(error.code) ?? 'cli_error'
      const message = str(error.message) ?? 'the Orca CLI reported an error'
      throw new OrcaCliError(code, `${label}: ${message}`)
    }
    if (envelope.ok === true && 'result' in envelope) return envelope.result
  }
  if (out.exitCode !== 0) {
    const why = firstLine(out.stderr) || firstLine(out.stdout) || `exit code ${String(out.exitCode)}`
    throw new OrcaCliError('cli_error', `${label}: ${why}`)
  }
  throw new OrcaCliError('bad_output', `${label}: output was not the expected JSON`)
}

// ---------- tolerant field readers ----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function clip(text: string | null, max: number): string | null {
  if (text === null) return null
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function normalizeStatus(value: unknown): ItemStatus | null {
  const raw = str(value)?.trim().toLowerCase().replace(/-/g, '_')
  return isItemStatus(raw) ? raw : null
}

// ---------- bots ----------

export function parseBots(result: unknown): BotInfo[] {
  const list = isRecord(result) && Array.isArray(result.bots) ? result.bots : []
  const bots: BotInfo[] = []
  for (const raw of list) {
    if (!isRecord(raw)) continue
    const name = str(raw.name)?.trim()
    if (!name) continue
    bots.push({ name, agent: str(raw.agent), paused: raw.paused === true })
  }
  return bots
}

export async function listBots(runner: CliRunner, signal?: AbortSignal): Promise<BotInfo[]> {
  return parseBots(await runJson(runner, ['bot', 'list'], signal))
}

// ---------- items ----------

function parseDecisions(raw: unknown): Decision[] {
  if (!Array.isArray(raw)) return []
  const decisions: Decision[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const question = clip(str(entry.question)?.trim() ?? null, DECISION_TEXT_MAX)
    if (!question) continue
    const replies = Array.isArray(entry.replies)
      ? entry.replies.flatMap((reply) => {
          if (!isRecord(reply)) return []
          const label = clip(str(reply.label)?.trim() ?? null, DECISION_TEXT_MAX)
          if (!label) return []
          return [
            { label, detail: clip(str(reply.detail), DECISION_TEXT_MAX), recommended: reply.recommended === true }
          ]
        })
      : []
    decisions.push({ question, replies })
  }
  return decisions
}

function parseQuestion(raw: unknown): ItemQuestion | null {
  if (!isRecord(raw)) return null
  return { eventId: str(raw.eventId), gist: clip(str(raw.gist), NOTE_MAX), decisions: parseDecisions(raw.decisions) }
}

function parseWorkers(links: unknown[]): { workers: ItemWorker[]; otherLinks: number } {
  const workers: ItemWorker[] = []
  let otherLinks = 0
  for (const link of links) {
    if (!isRecord(link)) continue
    if (link.kind === 'dispatch' && str(link.ref)) {
      workers.push({
        ref: str(link.ref) as string,
        title: clip(str(link.title), TITLE_MAX) ?? (str(link.ref) as string),
        state: str(link.state) ?? 'unknown',
        settledAt: num(link.settledAt)
      })
    } else {
      otherLinks += 1
    }
  }
  return { workers, otherLinks }
}

function noteOf(value: unknown): string | null {
  if (typeof value === 'string') return clip(value, NOTE_MAX)
  if (isRecord(value)) return clip(str(value.note) ?? str(value.text) ?? str(value.reason), NOTE_MAX)
  return null
}

/** One item from `bot item list` / `bot item show`; null when the row is unusable. */
export function parseItem(raw: unknown): ItemSummary | null {
  if (!isRecord(raw)) return null
  const number = num(raw.number)
  const status = normalizeStatus(raw.status)
  if (number === null || status === null) return null
  const chat = isRecord(raw.chat) ? raw.chat : null
  const owner = isRecord(raw.owner) ? raw.owner : null
  const { workers, otherLinks } = parseWorkers(Array.isArray(raw.links) ? raw.links : [])
  return {
    number,
    uid: str(raw.uid) ?? '',
    ownerBot: owner ? str(owner.name)?.trim() || null : null,
    title: clip(str(raw.title)?.trim() || `Item #${number}`, TITLE_MAX) as string,
    status,
    chatTitle: chat ? str(chat.title) : null,
    chatKind: chat ? str(chat.kind) : null,
    version: num(raw.version) ?? 0,
    lastEventId: str(raw.lastEventId),
    lastActivityAt: num(raw.lastActivityAt) ?? num(raw.updatedAt),
    closedAt: num(raw.closedAt),
    closeNote: noteOf(raw.closeNote),
    waitNote: noteOf(raw.wait),
    workers,
    otherLinks,
    question: status === 'needs_you' ? parseQuestion(raw.question) : null
  }
}

export function countsFrom(rawCounts: unknown, items: readonly ItemSummary[]): Counts {
  const counts = emptyCounts()
  if (isRecord(rawCounts)) {
    for (const [key, value] of Object.entries(rawCounts)) {
      const status = normalizeStatus(key)
      const n = num(value)
      if (status && n !== null && n >= 0) counts[status] += n
    }
  } else {
    for (const item of items) counts[item.status] += 1
  }
  counts.open = counts.needs_you + counts.in_progress + counts.waiting + counts.planned
  counts.closed = counts.done + counts.canceled
  return counts
}

export interface ItemList {
  items: ItemSummary[]
  counts: Counts
  truncated: boolean
}

/** Every item of a bot, open and closed, following `nextCursor` up to a page cap. */
export async function listItems(
  runner: CliRunner,
  bot: string,
  options: { pageLimit?: number; maxPages?: number; signal?: AbortSignal } = {}
): Promise<ItemList> {
  const pageLimit = options.pageLimit ?? ITEM_PAGE_LIMIT
  const maxPages = options.maxPages ?? MAX_ITEM_PAGES
  const byNumber = new Map<number, ItemSummary>()
  let rawCounts: unknown
  let cursor: string | null = null
  let truncated = false
  for (let page = 0; page < maxPages; page++) {
    const args = ['bot', 'item', 'list', '--bot', bot, '--all', '--limit', String(pageLimit)]
    if (cursor) args.push('--cursor', cursor)
    const result = await runJson(runner, args, options.signal)
    if (!isRecord(result)) throw new OrcaCliError('bad_output', 'orca bot item list: missing result')
    if (page === 0) rawCounts = result.counts
    for (const raw of Array.isArray(result.items) ? result.items : []) {
      const item = parseItem(raw)
      if (item && !byNumber.has(item.number)) byNumber.set(item.number, item)
    }
    const next = str(result.nextCursor)
    if (!next || next === cursor) {
      cursor = null
      break
    }
    cursor = next
    if (page === maxPages - 1) truncated = true
  }
  const items = [...byNumber.values()]
  return { items, counts: countsFrom(rawCounts, items), truncated }
}

// ---------- detail ----------

function actorLabel(actor: unknown): string {
  if (!isRecord(actor)) return 'Orca'
  if (actor.kind === 'owner') return 'You'
  if (actor.kind === 'bot') return 'Bot'
  return str(actor.kind) ?? 'Orca'
}

const STATUS_LABEL: Record<ItemStatus, string> = {
  needs_you: 'Needs you',
  in_progress: 'In progress',
  waiting: 'Waiting',
  planned: 'Planned',
  done: 'Done',
  canceled: 'Canceled'
}

function statusText(value: unknown): string {
  const status = normalizeStatus(value)
  return status ? STATUS_LABEL[status] : (str(value) ?? '?')
}

function eventText(kind: string, data: Record<string, unknown>): string {
  switch (kind) {
    case 'made':
      return `Created “${str(data.title) ?? ''}”`
    case 'linked': {
      const links = Array.isArray(data.links) ? data.links.filter((l): l is string => typeof l === 'string') : []
      return `Linked ${links.join(', ') || 'a reference'}`
    }
    case 'commented': {
      const text = str(data.text) ?? ''
      const ask = str(data.ask)
      return ask && !text.includes(ask) ? `${text}\n${ask}` : text
    }
    case 'status': {
      const note = str(data.note) ?? str(data.cause)
      return `${statusText(data.from)} → ${statusText(data.to)}${note ? ` — ${note}` : ''}`
    }
    default: {
      const text = str(data.text) ?? str(data.note)
      return text ?? JSON.stringify(data)
    }
  }
}

export function parseEvents(raw: unknown): ItemEvent[] {
  if (!Array.isArray(raw)) return []
  const events: ItemEvent[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const kind = str(entry.kind) ?? 'event'
    const data = isRecord(entry.data) ? entry.data : {}
    const event: ItemEvent = {
      id: str(entry.id) ?? `e${events.length}`,
      kind,
      actor: actorLabel(entry.actor),
      at: num(entry.at),
      text: clipMarkdown(eventText(kind, data).trim(), EVENT_TEXT_MAX) ?? ''
    }
    if (kind === 'status') {
      event.from = normalizeStatus(data.from)
      event.to = normalizeStatus(data.to)
      event.note = clip(str(data.note) ?? str(data.cause), NOTE_MAX)
    } else if (kind === 'linked' && Array.isArray(data.links)) {
      event.links = data.links.filter((l): l is string => typeof l === 'string')
    }
    events.push(event)
  }
  return events.slice(-DETAIL_EVENTS_MAX)
}

export function parseDetail(result: unknown): ItemDetail {
  const rawItem = isRecord(result) ? result.item : undefined
  const summary = parseItem(rawItem)
  if (!summary || !isRecord(rawItem)) throw new OrcaCliError('bad_output', 'orca bot item show: missing item')
  const links = (Array.isArray(rawItem.links) ? rawItem.links : []).flatMap((link) => {
    if (!isRecord(link) || !str(link.ref)) return []
    return [
      {
        kind: str(link.kind) ?? 'link',
        ref: str(link.ref) as string,
        title: clip(str(link.title), TITLE_MAX),
        state: str(link.state)
      }
    ]
  })
  return {
    ...summary,
    description: clipMarkdown(str(rawItem.description), LONG_TEXT_MAX),
    doneMeans: clipMarkdown(str(rawItem.doneMeans), LONG_TEXT_MAX),
    links,
    events: parseEvents(isRecord(result) ? result.events : undefined)
  }
}

export async function showItem(runner: CliRunner, number: number, signal?: AbortSignal): Promise<ItemDetail> {
  if (!Number.isInteger(number) || number <= 0)
    throw new OrcaCliError('invalid_input', 'item number must be a positive integer')
  return parseDetail(await runJson(runner, ['bot', 'item', 'show', String(number)], signal))
}
