// Shared domain types for the worker and the panel. Pure types only: the panel imports this file,
// so it must never import Node built-ins.

export type ItemStatus = 'needs_you' | 'in_progress' | 'waiting' | 'planned' | 'done' | 'canceled'

export const OPEN_STATUSES: readonly ItemStatus[] = ['needs_you', 'in_progress', 'waiting', 'planned']
export const CLOSED_STATUSES: readonly ItemStatus[] = ['done', 'canceled']
export const ALL_STATUSES: readonly ItemStatus[] = [...OPEN_STATUSES, ...CLOSED_STATUSES]

export interface BotInfo {
  name: string
  agent: string | null
  paused: boolean
}

/** Compact per-bot counts cached by the worker for the 1-click bot switcher. */
export interface BotSummary {
  open: number
  needs_you: number
  in_progress: number
}

export interface DecisionReply {
  label: string
  detail: string | null
  recommended: boolean
}

export interface Decision {
  question: string
  replies: DecisionReply[]
}

export interface ItemQuestion {
  eventId: string | null
  gist: string | null
  decisions: Decision[]
}

/** A linked worker (an Orca dispatch). */
export interface ItemWorker {
  ref: string
  title: string
  state: string
  settledAt: number | null
}

export interface ItemSummary {
  number: number
  uid: string
  /** Name of the bot that owns the item (`owner.name`), when the CLI reports it. */
  ownerBot: string | null
  title: string
  status: ItemStatus
  chatTitle: string | null
  chatKind: string | null
  version: number
  lastEventId: string | null
  lastActivityAt: number | null
  closedAt: number | null
  closeNote: string | null
  waitNote: string | null
  workers: ItemWorker[]
  otherLinks: number
  question: ItemQuestion | null
}

export interface ItemEvent {
  id: string
  kind: string
  actor: string
  at: number | null
  /** Display text (Markdown for comments); kept for older panels and plain readers. */
  text: string
  /** `status` events: the transition, when the CLI names known statuses. */
  from?: ItemStatus | null
  to?: ItemStatus | null
  /** `status` events: the note or cause, if any. */
  note?: string | null
  /** `linked` events: the raw refs, e.g. `url:https://…` or `dispatch:ctx_…`. */
  links?: string[]
}

export interface ItemDetail extends ItemSummary {
  description: string | null
  doneMeans: string | null
  links: { kind: string; ref: string; title: string | null; state: string | null }[]
  events: ItemEvent[]
}

export interface Counts {
  needs_you: number
  in_progress: number
  waiting: number
  planned: number
  done: number
  canceled: number
  open: number
  closed: number
}

export type ActionKind = 'answer_decision' | 'done' | 'cancel' | 'comment' | 'reopen'

export const ACTION_KINDS: readonly ActionKind[] = ['answer_decision', 'done', 'cancel', 'comment', 'reopen']

/** What the panel asks the worker to send. */
export interface ActionRequest {
  bot: string
  action: ActionKind
  itemNumber: number
  decisionQuestion?: string
  selectedOption?: string
  replyText?: string
  note?: string
  reason?: string
  text?: string
}

export interface PendingAction {
  actionId: string
  bot: string
  itemNumber: number
  action: ActionKind
  summary: string
  sentAt: number
  baseVersion: number
  baseLastEventId: string | null
}

export interface Notice {
  id: string
  tone: 'success' | 'warning' | 'danger' | 'neutral'
  text: string
  at: number
}

export interface Snapshot {
  bots: BotInfo[]
  bot: string | null
  /** Cached per-bot counts (open / needs_you / in_progress), populated as bots load or pre-warm. */
  botSummaries?: Record<string, BotSummary>
  items: ItemSummary[]
  counts: Counts
  /** True when the item list hit the page cap and older items were left out. */
  truncated: boolean
  fetchedAt: number | null
  loading: boolean
  error: string | null
  actionWebhookConfigured: boolean
  /** Origin only, e.g. `https://hooks.example.com/…`; never the full URL. */
  actionWebhookPreview: string | null
  pending: PendingAction[]
  notices: Notice[]
  pollIntervalSec: number
  setupCommand: string | null
}

export interface ActionResult {
  ok: boolean
  actionId: string | null
  error: string | null
  snapshot: Snapshot
}

export interface WebhookSaveResult {
  ok: boolean
  error: string | null
  snapshot: Snapshot
}

export function emptyCounts(): Counts {
  return { needs_you: 0, in_progress: 0, waiting: 0, planned: 0, done: 0, canceled: 0, open: 0, closed: 0 }
}

export function isItemStatus(value: unknown): value is ItemStatus {
  return typeof value === 'string' && (ALL_STATUSES as readonly string[]).includes(value)
}

export function isOpenStatus(status: ItemStatus): boolean {
  return (OPEN_STATUSES as readonly string[]).includes(status)
}
