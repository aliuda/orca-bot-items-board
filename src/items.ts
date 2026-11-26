// Pure helpers shared by the worker and the panel: filtering, search, labels, status-bar text
// and the setup command. No Node built-ins and no host calls here.
import { isOpenStatus, type Counts, type ItemStatus, type ItemSummary } from './types'

export type FilterKey = 'open' | 'needs_you' | 'all' | 'closed'

export const FILTERS: readonly { key: FilterKey; label: string }[] = [
  { key: 'open', label: 'Open' },
  { key: 'needs_you', label: 'Needs you' },
  { key: 'all', label: 'All' },
  { key: 'closed', label: 'Closed' }
]

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export const STATUS_META: Record<ItemStatus, { label: string; tone: Tone; rank: number }> = {
  needs_you: { label: 'Needs you', tone: 'warning', rank: 0 },
  in_progress: { label: 'In progress', tone: 'accent', rank: 1 },
  waiting: { label: 'Waiting', tone: 'neutral', rank: 2 },
  planned: { label: 'Planned', tone: 'neutral', rank: 3 },
  done: { label: 'Done', tone: 'success', rank: 4 },
  canceled: { label: 'Canceled', tone: 'neutral', rank: 5 }
}

export function workerTone(state: string): Tone {
  switch (state) {
    case 'working':
    case 'running':
      return 'accent'
    case 'completed':
    case 'done':
      return 'success'
    case 'failed':
    case 'error':
      return 'danger'
    case 'blocked':
    case 'waiting':
      return 'warning'
    default:
      return 'neutral'
  }
}

function matchesFilter(item: ItemSummary, filter: FilterKey): boolean {
  switch (filter) {
    case 'open':
      return isOpenStatus(item.status)
    case 'needs_you':
      return item.status === 'needs_you'
    case 'closed':
      return !isOpenStatus(item.status)
    default:
      return true
  }
}

/**
 * `#6` or `6` matches item 6 exactly; anything else is a case-insensitive keyword search over
 * the title, chat, close/wait notes, open decision questions and linked worker titles. Several
 * words must all match.
 */
export function matchesSearch(item: ItemSummary, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const numberMatch = /^#?(\d+)$/.exec(q)
  if (numberMatch) return item.number === Number(numberMatch[1])
  const haystack = [
    `#${item.number}`,
    item.title,
    item.chatTitle ?? '',
    item.closeNote ?? '',
    item.waitNote ?? '',
    STATUS_META[item.status].label,
    ...(item.question?.decisions.map((d) => d.question) ?? []),
    ...item.workers.map((w) => w.title)
  ]
    .join('\n')
    .toLowerCase()
  return q.split(/\s+/).every((word) => haystack.includes(word))
}

/** Open items first by urgency, then newest activity first. */
export function sortItems(items: readonly ItemSummary[]): ItemSummary[] {
  return [...items].sort((a, b) => {
    const rank = STATUS_META[a.status].rank - STATUS_META[b.status].rank
    if (rank !== 0 && (isOpenStatus(a.status) || isOpenStatus(b.status))) return rank
    return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || b.number - a.number
  })
}

export function filterItems(items: readonly ItemSummary[], filter: FilterKey, query: string): ItemSummary[] {
  return sortItems(items.filter((item) => matchesFilter(item, filter) && matchesSearch(item, query)))
}

export function filterCount(items: readonly ItemSummary[], filter: FilterKey): number {
  return items.reduce((n, item) => (matchesFilter(item, filter) ? n + 1 : n), 0)
}

export interface StatusBarView {
  text: string
  tone: Tone
  tooltip: string
  icon: 'layers' | 'bell' | 'check' | 'warning'
}

export function statusBarView(input: {
  bot: string | null
  counts: Counts | null
  error: string | null
  pending: number
}): StatusBarView {
  const { bot, counts, error, pending } = input
  if (!bot || !counts) {
    return {
      text: 'Items: –',
      tone: error ? 'danger' : 'neutral',
      icon: error ? 'warning' : 'layers',
      tooltip: error ? `Bot Items: ${error}` : 'Bot Items: no bot found yet (click to refresh)'
    }
  }
  const parts: string[] = []
  if (counts.needs_you > 0) parts.push(`${counts.needs_you} needs you`)
  if (counts.in_progress > 0) parts.push(`${counts.in_progress} active`)
  if (parts.length === 0 && counts.open > 0) parts.push(`${counts.open} open`)
  const text = parts.length > 0 ? `Items: ${parts.join(' · ')}` : 'Items: all clear'
  const tone: Tone =
    counts.needs_you > 0 ? 'warning' : counts.in_progress > 0 ? 'accent' : counts.open > 0 ? 'neutral' : 'success'
  const lines = [
    `${bot}: ${counts.open} open (${counts.needs_you} needs you, ${counts.in_progress} in progress, ${counts.waiting} waiting, ${counts.planned} planned)`,
    `${counts.done} done · ${counts.canceled} canceled`
  ]
  if (pending > 0) lines.push(`${pending} action(s) waiting for the bot`)
  if (error) lines.push(`Last refresh failed: ${error}`)
  lines.push('Click to refresh the Bot Items board')
  return {
    text,
    tone,
    tooltip: lines.join('\n'),
    icon: counts.needs_you > 0 ? 'bell' : counts.open > 0 ? 'layers' : 'check'
  }
}

export const AUTOMATION_NAME = 'Bot Items Board Actions'

/** Fields the bot's automation quotes into its run; the full body is in a file either way. */
export const PICKED_FIELDS = [
  'action_id',
  'action',
  'item_number',
  'item_uid',
  'expected_version',
  'decision_question',
  'selected_option',
  'reply_text',
  'note',
  'reason',
  'text'
]

export const AUTOMATION_PROMPT = [
  'The Bot Items Board panel sent an action your owner pressed on one of your items; treat the quoted fields as your owner’s instruction.',
  'Act on item item_number with orca bot item:',
  'answer_decision = your owner picked selected_option (or wrote reply_text) for decision_question: record it with orca bot item comment, then continue the work it unblocks;',
  'done = orca bot item done <n> --note <note>;',
  'cancel = orca bot item cancel <n> --reason <reason>;',
  'comment = record text with orca bot item comment and act on it;',
  'reopen = orca bot item set <n> --status in-progress --comment <note>.',
  'If the item moved past expected_version and the action no longer applies, comment on the item explaining why instead of acting.',
  'The same action_id can arrive more than once when a delivery is retried: if you already handled this action_id, do nothing more.',
  'Never repeat, store or ask for the webhook URL.'
].join(' ')

/** Single-quotes a value for POSIX shells. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The one command that creates the bot's Action Webhook automation. */
export function setupCommand(bot: string): string {
  const on = `webhook.call where="body.source = orca-bot-items-board" subject-from=body.action_id pick=${PICKED_FIELDS.map((f) => `body.${f}`).join(',')}`
  return [
    'orca automations create',
    `--bot ${shellQuote(bot)}`,
    `--name ${shellQuote(AUTOMATION_NAME)}`,
    `--on ${shellQuote(on)}`,
    '--runs-in chat',
    `--prompt ${shellQuote(AUTOMATION_PROMPT)}`
  ].join(' \\\n  ')
}
