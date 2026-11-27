// The worker's brain: polls the Orca CLI, keeps the board snapshot, sends owner actions to the
// bot's Action Webhook, tracks pending actions until the item moves, and keeps the status bar
// and desktop notifications current. Every clock, timer, process and network call is injected
// so tests drive it deterministically.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  buildPayload,
  deliver,
  describeError,
  maskWebhookUrl,
  normalizeWebhookUrl,
  summarizeAction,
  validateAction,
  WebhookStore,
  type FetchLike
} from './action-dispatcher'
import { setupCommand, statusBarView, type StatusBarView } from './items'
import { listBots, listItems, showItem, type CliRunner } from './orca-cli'
import {
  ACTION_KINDS,
  emptyCounts,
  type ActionRequest,
  type ActionResult,
  type BotInfo,
  type Counts,
  type ItemDetail,
  type ItemSummary,
  type Notice,
  type PendingAction,
  type Snapshot,
  type WebhookSaveResult
} from './types'

export const STATUS_ITEM_ID = 'bot-items-status'
export const PROBE_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000]
export const PENDING_TIMEOUT_MS = 120_000
export const STARTUP_DELAY_MS = 2_500
export const DEFAULT_POLL_SEC = 15
export const MIN_POLL_SEC = 5
export const MAX_POLL_SEC = 300
const MAX_NOTICES = 4

export const STORAGE_KEYS = {
  selectedBot: 'selectedBot',
  pending: 'pendingActions',
  needsYouSeen: 'needsYouSeen'
} as const

export type TimerHandle = unknown

export interface BoardDeps {
  runner: CliRunner
  fetch: FetchLike
  sleep: (ms: number) => Promise<void>
  now: () => number
  newId: () => string
  setTimer: (fn: () => void, ms: number) => TimerHandle
  clearTimer: (handle: TimerHandle) => void
  probeDelaysMs?: readonly number[]
  pendingTimeoutMs?: number
  startupDelayMs?: number
}

interface Settings {
  defaultBot: string
  pollIntervalSec: number
  notifyOnNeedsYou: boolean
}

export class InputError extends Error {
  readonly code = 'invalid_params'
}

function clampPoll(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : DEFAULT_POLL_SEC
  return Math.min(MAX_POLL_SEC, Math.max(MIN_POLL_SEC, n))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Identifies one open question on an item; stable while the question is unchanged. */
function needsYouKey(item: ItemSummary): string {
  const q = item.question
  const stable = q?.eventId || q?.decisions.map((d) => d.question).join('|') || q?.gist || 'needs_you'
  return `${item.number}:${stable}`
}

const TEXT_FIELDS = ['decisionQuestion', 'selectedOption', 'replyText', 'note', 'reason', 'text'] as const

function stripDetail(detail: ItemDetail): ItemSummary {
  const { description: _d, doneMeans: _m, links: _l, events: _e, ...summary } = detail
  return summary
}

export class Board {
  private bots: BotInfo[] = []
  private bot: string | null = null
  private items: ItemSummary[] = []
  private counts: Counts = emptyCounts()
  private truncated = false
  private fetchedAt: number | null = null
  private error: string | null = null
  private loading = false
  private pending: PendingAction[] = []
  private notices: Notice[] = []
  private needsYouSeen: Record<string, string[]> = {}
  private selectedBot: string | null = null
  private webhookPreview: string | null = null
  private settings: Settings = { defaultBot: '', pollIntervalSec: DEFAULT_POLL_SEC, notifyOnNeedsYou: true }

  private inFlight: Promise<void> | null = null
  private rerun = false
  private pollTimer: TimerHandle | null = null
  private readonly probeTimers = new Set<TimerHandle>()
  private disposed = false
  private lastStatusBar = ''
  private lastPosted = ''
  private readonly webhooks: WebhookStore
  /** `bot#number` of actions being sent right now, so a double press sends once. */
  private readonly sending = new Set<string>()

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly deps: BoardDeps
  ) {
    this.webhooks = new WebhookStore(orca.secrets)
  }

  // ---------- lifecycle ----------

  async start(): Promise<void> {
    await this.loadState()
    await this.updateStatusBar()
    this.schedulePoll(this.deps.startupDelayMs ?? STARTUP_DELAY_MS)
  }

  dispose(): void {
    this.disposed = true
    if (this.pollTimer !== null) this.deps.clearTimer(this.pollTimer)
    this.pollTimer = null
    for (const timer of this.probeTimers) this.deps.clearTimer(timer)
    this.probeTimers.clear()
  }

  private async loadState(): Promise<void> {
    await this.readSettings()
    const [selected, pending, seen] = await Promise.all([
      this.orca.storage.get(STORAGE_KEYS.selectedBot),
      this.orca.storage.get(STORAGE_KEYS.pending),
      this.orca.storage.get(STORAGE_KEYS.needsYouSeen)
    ])
    this.selectedBot = typeof selected === 'string' && selected ? selected : null
    if (Array.isArray(pending)) {
      this.pending = pending.filter((p): p is PendingAction & Record<string, never> => {
        if (!isRecord(p)) return false
        return (
          typeof p.actionId === 'string' &&
          typeof p.bot === 'string' &&
          typeof p.itemNumber === 'number' &&
          typeof p.sentAt === 'number' &&
          typeof p.baseVersion === 'number' &&
          typeof p.summary === 'string' &&
          (p.baseLastEventId === null || typeof p.baseLastEventId === 'string') &&
          (ACTION_KINDS as readonly unknown[]).includes(p.action)
        )
      })
    }
    if (isRecord(seen)) {
      for (const [bot, keys] of Object.entries(seen)) {
        if (Array.isArray(keys)) this.needsYouSeen[bot] = keys.filter((k): k is string => typeof k === 'string')
      }
    }
  }

  private async readSettings(): Promise<void> {
    let all: Record<string, unknown> = {}
    try {
      all = (await this.orca.settings.get()) as Record<string, unknown>
    } catch (err) {
      this.orca.log(`settings unavailable: ${describeError(err)}`)
    }
    this.settings = {
      defaultBot: typeof all.defaultBot === 'string' ? all.defaultBot.trim() : '',
      pollIntervalSec: clampPoll(all.pollIntervalSec),
      notifyOnNeedsYou: all.notifyOnNeedsYou !== false
    }
  }

  /** Settings changed in Orca's Settings page. */
  async onSettingsChanged(key: string): Promise<void> {
    const before = this.settings.defaultBot
    await this.readSettings()
    if (key === 'defaultBot' && this.settings.defaultBot !== before) {
      this.selectedBot = null
      await this.orca.storage.delete(STORAGE_KEYS.selectedBot).catch((err: unknown) => {
        this.orca.log(`could not clear the selected bot: ${describeError(err)}`)
      })
    }
    if (key === 'pollIntervalSec') this.schedulePoll(this.settings.pollIntervalSec * 1000)
    if (key === 'defaultBot' || key === 'orcaCliPath') await this.refresh()
    else this.publish()
  }

  private schedulePoll(ms: number): void {
    if (this.disposed) return
    if (this.pollTimer !== null) this.deps.clearTimer(this.pollTimer)
    this.pollTimer = this.deps.setTimer(() => {
      this.pollTimer = null
      void this.refresh().finally(() => this.schedulePoll(this.settings.pollIntervalSec * 1000))
    }, ms)
  }

  private scheduleProbes(): void {
    for (const delay of this.deps.probeDelaysMs ?? PROBE_DELAYS_MS) {
      const timer = this.deps.setTimer(() => {
        this.probeTimers.delete(timer)
        void this.refresh()
      }, delay)
      this.probeTimers.add(timer)
    }
    const expiry = this.deps.setTimer(
      () => {
        this.probeTimers.delete(expiry)
        void this.refresh()
      },
      (this.deps.pendingTimeoutMs ?? PENDING_TIMEOUT_MS) + 1_000
    )
    this.probeTimers.add(expiry)
  }

  // ---------- reading ----------

  /** Re-reads bots and items. Concurrent calls share one run; a call during a run queues one more. */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.inFlight) {
      this.rerun = true
      return this.inFlight
    }
    this.inFlight = (async () => {
      try {
        do {
          this.rerun = false
          try {
            await this.refreshOnce()
          } catch (err) {
            // refreshOnce handles CLI errors itself; this guards timers that fire and forget.
            this.orca.log(`refresh crashed: ${describeError(err)}`)
          }
        } while (this.rerun && !this.disposed)
      } finally {
        this.inFlight = null
      }
    })()
    return this.inFlight
  }

  private pickBot(bots: BotInfo[]): { bot: string | null; warning: string | null } {
    const names = bots.map((b) => b.name)
    if (this.selectedBot && names.includes(this.selectedBot)) return { bot: this.selectedBot, warning: null }
    const preferred = this.settings.defaultBot
    if (preferred && names.includes(preferred)) return { bot: preferred, warning: null }
    const warning = preferred ? `Default bot “${preferred}” was not found; showing ${names[0] ?? 'nothing'}.` : null
    return { bot: names[0] ?? null, warning }
  }

  private async refreshOnce(): Promise<void> {
    this.loading = true
    this.publish()
    try {
      await this.readSettings()
      this.bots = await listBots(this.deps.runner)
      const { bot, warning } = this.pickBot(this.bots)
      if (bot !== this.bot) {
        this.items = []
        this.counts = emptyCounts()
        this.truncated = false
      }
      this.bot = bot
      if (warning) this.addNotice('warning', warning, `default-bot:${this.settings.defaultBot}`)
      if (bot) {
        const list = await listItems(this.deps.runner, bot)
        this.items = list.items
        this.counts = list.counts
        this.truncated = list.truncated
        await this.afterItems(bot)
      }
      this.webhookPreview = bot ? maskWebhookUrl(await this.webhooks.get(bot)) : null
      this.fetchedAt = this.deps.now()
      this.error = null
    } catch (err) {
      this.error = describeError(err)
      this.orca.log(`refresh failed: ${this.error}`)
    } finally {
      this.loading = false
      await this.expirePending()
      await this.updateStatusBar()
      this.publish()
    }
  }

  private async afterItems(bot: string): Promise<void> {
    await this.settlePending(bot)
    await this.notifyNeedsYou(bot)
  }

  /** Clears a pending action once its item's version or last event moves. */
  private async settlePending(bot: string): Promise<void> {
    const byNumber = new Map(this.items.map((item) => [item.number, item]))
    const keep: PendingAction[] = []
    for (const pending of this.pending) {
      const item = pending.bot === bot ? byNumber.get(pending.itemNumber) : undefined
      if (item && (item.version > pending.baseVersion || item.lastEventId !== pending.baseLastEventId)) {
        this.addNotice('success', `#${item.number} updated by the bot (${pending.summary}).`)
        continue
      }
      keep.push(pending)
    }
    if (keep.length !== this.pending.length) await this.savePending(keep)
  }

  private async expirePending(): Promise<void> {
    const timeout = this.deps.pendingTimeoutMs ?? PENDING_TIMEOUT_MS
    const now = this.deps.now()
    const keep = this.pending.filter((pending) => {
      if (now - pending.sentAt <= timeout) return true
      this.addNotice(
        'warning',
        `#${pending.itemNumber}: no item update ${Math.round(timeout / 1000)}s after your action (${pending.summary}). The bot may still be working; check its chat.`
      )
      return false
    })
    if (keep.length !== this.pending.length) await this.savePending(keep)
  }

  /** Memory is the source of truth; storage only carries pending actions across restarts. */
  private async savePending(next: PendingAction[]): Promise<void> {
    this.pending = next
    try {
      await this.orca.storage.set(STORAGE_KEYS.pending, next as unknown as JsonValue)
    } catch (err) {
      this.orca.log(`could not persist pending actions: ${describeError(err)}`)
    }
  }

  private async notifyNeedsYou(bot: string): Promise<void> {
    const current = this.items.filter((item) => item.status === 'needs_you')
    const keys = current.map(needsYouKey)
    const previous = this.needsYouSeen[bot]
    if (previous && this.settings.notifyOnNeedsYou) {
      const seen = new Set(previous)
      const fresh = current.filter((item) => !seen.has(needsYouKey(item)))
      for (const item of fresh.slice(0, 3)) {
        const question = item.question?.decisions[0]?.question
        await this.notify(`${bot}: #${item.number} needs you`, question ? `${item.title}\n${question}` : item.title)
      }
      if (fresh.length > 3)
        await this.notify(`${bot}: ${fresh.length - 3} more items need you`, 'Open the Bot Items board.')
    }
    const same = previous && previous.length === keys.length && previous.every((k, i) => k === keys[i])
    if (!same) {
      this.needsYouSeen = { ...this.needsYouSeen, [bot]: keys }
      try {
        await this.orca.storage.set(STORAGE_KEYS.needsYouSeen, this.needsYouSeen)
      } catch (err) {
        this.orca.log(`could not persist seen questions: ${describeError(err)}`)
      }
    }
  }

  private async notify(title: string, body: string): Promise<void> {
    try {
      await this.orca.host.call('notifications.show', { title: title.slice(0, 120), body: body.slice(0, 400) })
    } catch (err) {
      this.orca.log(`notification failed: ${describeError(err)}`)
    }
  }

  private addNotice(tone: Notice['tone'], text: string, id?: string): void {
    const noticeId = id ?? this.deps.newId()
    if (id && this.notices.some((n) => n.id === id)) return
    this.notices = [{ id: noticeId, tone, text, at: this.deps.now() }, ...this.notices].slice(0, MAX_NOTICES)
  }

  // ---------- outputs ----------

  snapshot(): Snapshot {
    return {
      bots: this.bots,
      bot: this.bot,
      items: this.items,
      counts: this.counts,
      truncated: this.truncated,
      fetchedAt: this.fetchedAt,
      loading: this.loading,
      error: this.error,
      actionWebhookConfigured: this.webhookPreview !== null,
      actionWebhookPreview: this.webhookPreview,
      pending: this.pending.filter((p) => p.bot === this.bot),
      notices: this.notices,
      pollIntervalSec: this.settings.pollIntervalSec,
      setupCommand: this.bot ? setupCommand(this.bot) : null
    }
  }

  private publish(): void {
    if (this.disposed) return
    const snapshot = this.snapshot()
    const json = JSON.stringify(snapshot)
    if (json === this.lastPosted) return
    this.lastPosted = json
    try {
      this.orca.panels.post('board.updated', snapshot)
    } catch (err) {
      this.orca.log(`post failed: ${describeError(err)}`)
    }
  }

  statusBar(): StatusBarView {
    return statusBarView({
      bot: this.bot,
      counts: this.fetchedAt === null ? null : this.counts,
      error: this.error,
      pending: this.pending.filter((p) => p.bot === this.bot).length
    })
  }

  private async updateStatusBar(): Promise<void> {
    const view = this.statusBar()
    const json = JSON.stringify(view)
    if (json === this.lastStatusBar) return
    try {
      await this.orca.host.call('statusBar.update', { id: STATUS_ITEM_ID, ...view, visible: true })
      this.lastStatusBar = json
    } catch (err) {
      this.orca.log(`status bar update failed: ${describeError(err)}`)
    }
  }

  summaryLine(): string {
    if (this.error && this.fetchedAt === null) return `Bot Items: ${this.error}`
    if (!this.bot) return 'Bot Items: no bots found on this computer.'
    const c = this.counts
    return `${this.bot}: ${c.open} open (${c.needs_you} needs you, ${c.in_progress} in progress, ${c.waiting} waiting, ${c.planned} planned) · ${c.done} done · ${c.canceled} canceled`
  }

  // ---------- panel requests ----------

  async getSnapshot(): Promise<Snapshot> {
    if (this.fetchedAt === null && !this.inFlight) await this.refresh()
    else if (this.inFlight) await this.inFlight
    return this.snapshot()
  }

  async selectBot(name: string): Promise<Snapshot> {
    const bot = name.trim()
    if (!bot) throw new InputError('Pick a bot.')
    this.selectedBot = bot
    await this.orca.storage.set(STORAGE_KEYS.selectedBot, bot)
    await this.refresh()
    return this.snapshot()
  }

  /**
   * Puts a fresher row from `bot item show` into the board, keeping the counts in step. Skipped
   * when the board moved to another bot meanwhile or the row is not on the board.
   */
  private foldRow(bot: string, row: ItemSummary): boolean {
    if (this.bot !== bot) return false
    const index = this.items.findIndex((item) => item.number === row.number)
    if (index < 0) return false
    const old = this.items[index]!
    this.items = this.items.map((item, i) => (i === index ? row : item))
    if (old.status !== row.status) {
      const counts = { ...this.counts }
      counts[old.status] = Math.max(0, counts[old.status] - 1)
      counts[row.status] += 1
      counts.open = counts.needs_you + counts.in_progress + counts.waiting + counts.planned
      counts.closed = counts.done + counts.canceled
      this.counts = counts
    }
    return true
  }

  private ownerMismatch(detail: ItemDetail, bot: string | null): string | null {
    if (!bot || !detail.ownerBot || detail.ownerBot === bot) return null
    return `#${detail.number} belongs to ${detail.ownerBot}, not ${bot}.`
  }

  async detail(number: number): Promise<ItemDetail> {
    if (!Number.isInteger(number) || number <= 0) throw new InputError('Item number must be a positive integer.')
    const bot = this.bot
    const detail = await showItem(this.deps.runner, number)
    const mismatch = this.ownerMismatch(detail, bot)
    if (mismatch) throw new InputError(mismatch)
    // Fold the fresher row back into the board so pending badges can clear right away.
    if (bot && this.foldRow(bot, stripDetail(detail))) {
      await this.settlePending(bot)
      await this.updateStatusBar()
      this.publish()
    }
    return detail
  }

  async saveWebhook(bot: string, url: string): Promise<WebhookSaveResult> {
    const name = bot.trim()
    if (!name) return { ok: false, error: 'Pick a bot first.', snapshot: this.snapshot() }
    try {
      if (!url.trim()) {
        await this.webhooks.remove(name)
      } else {
        const normalized = normalizeWebhookUrl(url)
        if ('error' in normalized) return { ok: false, error: normalized.error, snapshot: this.snapshot() }
        await this.webhooks.set(name, normalized.url)
      }
    } catch (err) {
      const error = `Could not store the webhook securely: ${describeError(err)}`
      this.orca.log(error)
      return { ok: false, error, snapshot: this.snapshot() }
    }
    if (name === this.bot) this.webhookPreview = maskWebhookUrl(await this.webhooks.get(name))
    this.publish()
    return { ok: true, error: null, snapshot: this.snapshot() }
  }

  async action(req: ActionRequest): Promise<ActionResult> {
    const fail = (error: string): ActionResult => ({ ok: false, actionId: null, error, snapshot: this.snapshot() })
    if (!isRecord(req) || typeof req.bot !== 'string' || !(ACTION_KINDS as readonly unknown[]).includes(req.action)) {
      return fail('That action is not supported.')
    }
    if (!Number.isInteger(req.itemNumber) || req.itemNumber <= 0) return fail('Item number must be a positive integer.')
    if (TEXT_FIELDS.some((field) => req[field] !== undefined && typeof req[field] !== 'string')) {
      return fail('Action fields must be text.')
    }
    if (req.bot !== this.bot) return fail(`The board is showing ${this.bot ?? 'no bot'}; refresh and try again.`)
    const key = `${req.bot}#${req.itemNumber}`
    if (this.sending.has(key) || this.pending.some((p) => p.bot === req.bot && p.itemNumber === req.itemNumber)) {
      return fail(`#${req.itemNumber} already has an action waiting for the bot.`)
    }
    // Claimed before the first await, so a second press cannot slip past the check above.
    this.sending.add(key)
    try {
      return await this.sendAction(req, fail)
    } finally {
      this.sending.delete(key)
    }
  }

  private async sendAction(req: ActionRequest, fail: (error: string) => ActionResult): Promise<ActionResult> {
    const url = await this.webhooks.get(req.bot)
    if (!url) return fail(`Set up the Action Webhook for ${req.bot} first.`)

    // Read the item fresh so expected_version and the pending baseline are exact.
    let item = this.items.find((i) => i.number === req.itemNumber)
    if (item) {
      try {
        const fresh = await showItem(this.deps.runner, req.itemNumber)
        const mismatch = this.ownerMismatch(fresh, req.bot)
        if (mismatch) return fail(mismatch)
        item = stripDetail(fresh)
        this.foldRow(req.bot, item)
      } catch (err) {
        this.orca.log(`fresh read before action failed, using the board's copy: ${describeError(err)}`)
      }
    }
    const invalid = validateAction(req, item)
    if (invalid || !item) return fail(invalid ?? 'Item not found.')

    const actionId = `act_${this.deps.newId()}`
    const payload = buildPayload(req, item, actionId, new Date(this.deps.now()))
    const result = await deliver(url, payload, { fetch: this.deps.fetch, sleep: this.deps.sleep })
    if (!result.ok) {
      const error = `Could not reach ${req.bot}'s Action Webhook after ${result.attempts} attempt(s): ${result.error ?? 'unknown error'}`
      this.orca.log(error)
      this.addNotice('danger', `#${item.number}: ${error}`)
      this.publish()
      return { ok: false, actionId, error, snapshot: this.snapshot() }
    }
    await this.savePending([
      ...this.pending,
      {
        actionId,
        bot: req.bot,
        itemNumber: item.number,
        action: req.action,
        summary: summarizeAction(payload),
        sentAt: this.deps.now(),
        baseVersion: item.version,
        baseLastEventId: item.lastEventId
      }
    ])
    this.scheduleProbes()
    await this.updateStatusBar()
    this.publish()
    return { ok: true, actionId, error: null, snapshot: this.snapshot() }
  }
}
