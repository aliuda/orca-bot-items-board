// Pure helpers shared by the worker and the panel: filtering, search, labels, status-bar text
// and the setup command. No Node built-ins and no host calls here.
import { isOpenStatus, type BotInfo, type BotSummary, type Counts, type ItemStatus, type ItemSummary } from './types'

/** Show a 1-click bot pill strip up to this many bots; fall back to `<Select>` above it. */
export const BOT_STRIP_MAX = 4

/**
 * Distinct identity icons from Orca's `IconName` catalog for bot pills. Deliberately excludes
 * generic `bot` and status/action icons (`bell`, `pause`, `check`, `warning`, `error`, `layers`)
 * so each bot keeps a recognizable silhouette that never collides with status cues.
 */
export type BotAvatarIcon =
  | 'rocket'
  | 'zap'
  | 'star'
  | 'lightbulb'
  | 'globe'
  | 'puzzle'
  | 'terminal'
  | 'blocks'

export const BOT_AVATAR_ICONS: readonly BotAvatarIcon[] = [
  'rocket',
  'zap',
  'star',
  'lightbulb',
  'globe',
  'puzzle',
  'terminal',
  'blocks'
]

function hashBotName(name: string): number {
  const normalized = name.trim().toLowerCase()
  let hash = 2166136261
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

/** Deterministic avatar icon for one bot name. */
export function botAvatarIcon(name: string): BotAvatarIcon {
  return BOT_AVATAR_ICONS[hashBotName(name) % BOT_AVATAR_ICONS.length]!
}

/**
 * Deterministic, collision-free avatar icons for a visible bot list: each bot starts at its
 * name-hashed slot and probes forward if an earlier bot already claimed it, so bots in the
 * 2–4 pill strip never share an identical icon.
 */
export function botAvatarIcons(bots: readonly BotInfo[]): Map<string, BotAvatarIcon> {
  const assigned = new Map<string, BotAvatarIcon>()
  const used = new Set<BotAvatarIcon>()
  const total = BOT_AVATAR_ICONS.length
  for (const bot of bots) {
    const start = hashBotName(bot.name) % total
    let chosen = BOT_AVATAR_ICONS[start]!
    for (let offset = 0; offset < total; offset++) {
      const candidate = BOT_AVATAR_ICONS[(start + offset) % total]!
      if (!used.has(candidate)) {
        chosen = candidate
        break
      }
    }
    assigned.set(bot.name, chosen)
    used.add(chosen)
  }
  return assigned
}

/** Compact label for a 1-click bot pill: name plus needs-you or open count when known. */
export function botPillLabel(bot: BotInfo, summary: BotSummary | undefined): string {
  if (bot.paused) return `${bot.name} (paused)`
  if (!summary) return bot.name
  if (summary.needs_you > 0) return `${bot.name} · ● ${summary.needs_you}`
  if (summary.open > 0) return `${bot.name} · ${summary.open}`
  return bot.name
}

/** Hover/focus tooltip for a 1-click bot pill with full agent and status breakdown. */
export function botPillTooltip(bot: BotInfo, summary: BotSummary | undefined, active: boolean): string {
  const parts: string[] = [bot.name]
  if (bot.agent) parts.push(bot.agent)
  if (bot.paused) parts.push('paused')
  if (summary) {
    const counts: string[] = []
    if (summary.needs_you > 0) counts.push(`${summary.needs_you} needs you`)
    if (summary.in_progress > 0) counts.push(`${summary.in_progress} active`)
    if (counts.length === 0 && summary.open > 0) counts.push(`${summary.open} open`)
    parts.push(counts.length > 0 ? counts.join(', ') : 'all clear')
  } else if (!active) {
    parts.push('click to switch')
  }
  return parts.join(' · ')
}

export type FilterKey = 'open' | 'needs_you' | 'all' | 'closed'

export const FILTERS: readonly { key: FilterKey; label: string }[] = [
  { key: 'open', label: 'Open' },
  { key: 'needs_you', label: 'Needs you' },
  { key: 'all', label: 'All' },
  { key: 'closed', label: 'Closed' }
]

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/*
 * Colour vocabulary, grounded in how Orca draws its five tones (renderer of Orca 1.4.248+):
 *   Badge: neutral = filled grey (secondary); accent = SOLID primary, a near-white block
 *     (#e5e5e5) in the dark theme and near-black (#171717) in light; success = outline pill with a
 *     green dot; warning = outline pill with an amber dot; danger = SOLID red (#ff6568 / #e40014).
 *   Text, Box border, Box background: success green (#86efac dark, #147638 light; border at 25%,
 *     tint at 10%), warning amber (#eab308 dark, #ca8a04 light; full border, 14% tint), danger red
 *     (12% tint), accent = primary (12% tint), neutral = theme hairline / muted surface.
 * There is no blue or info tone. So: amber = needs you (and nothing else), green = live work
 * (running workers, the In progress KPI lane, cards with a running worker), red = failure; item
 * statuses other than needs you are hairline pills told apart by glyph and brightness; and `accent`
 * is never used for a pill, because it renders as a stark white block in the dark theme.
 */

/** How a small status pill is drawn: Orca's own Badge, or a hairline pill with a glyph. */
export type ChipSpec =
  | { kind: 'badge'; tone: Tone; text: string }
  | {
      kind: 'pill'
      text: string
      glyph: string
      /** Glyph and text colour; 'muted' recedes. */
      tone: Tone | 'muted'
      /** A tinted, tone-bordered pill with a Spinner: something runs right now. */
      live?: boolean
    }

export interface StatusMeta {
  label: string
  /** The colour the status stands for (lane, card hairline). */
  tone: Tone
  glyph: string
  rank: number
}

export const STATUS_META: Record<ItemStatus, StatusMeta> = {
  needs_you: { label: 'Needs you', tone: 'warning', glyph: '●', rank: 0 },
  // Its KPI lane stays green (open, moving work); its item pill is neutral (see statusChip).
  in_progress: { label: 'In progress', tone: 'success', glyph: '◐', rank: 1 },
  waiting: { label: 'Waiting', tone: 'neutral', glyph: '◷', rank: 2 },
  planned: { label: 'Planned', tone: 'neutral', glyph: '○', rank: 3 },
  done: { label: 'Done', tone: 'success', glyph: '✓', rank: 4 },
  canceled: { label: 'Canceled', tone: 'neutral', glyph: '✕', rank: 5 }
}

/**
 * The item status pill. Only needs you is a coloured Badge (amber dotted outline). In progress is
 * a calm hairline pill with a half-filled ◐ in full foreground colour: it sits right beside the
 * green, tinted "N working" Spinner pill, so it must not be green itself, and its bright text keeps
 * it a step above the muted waiting ◷, planned ○ and canceled ✕ pills. Done keeps a green check.
 * No status is a filled grey Badge any more, so none can be mistaken for the chat Badge ("Home").
 */
export function statusChip(status: ItemStatus): ChipSpec {
  const meta = STATUS_META[status]
  switch (status) {
    case 'needs_you':
      return { kind: 'badge', tone: meta.tone, text: meta.label }
    case 'in_progress':
      return { kind: 'pill', tone: 'neutral', glyph: meta.glyph, text: meta.label }
    case 'done':
      return { kind: 'pill', tone: 'success', glyph: meta.glyph, text: meta.label }
    default:
      return { kind: 'pill', tone: 'muted', glyph: meta.glyph, text: meta.label }
  }
}

export type WorkerPhase = 'working' | 'completed' | 'failed' | 'blocked' | 'idle'

export function workerPhase(state: string): WorkerPhase {
  switch (state) {
    case 'working':
    case 'running':
      return 'working'
    case 'completed':
    case 'done':
      return 'completed'
    case 'failed':
    case 'error':
      return 'failed'
    case 'blocked':
    case 'waiting':
      return 'blocked'
    default:
      return 'idle'
  }
}

export function workerTone(state: string): Tone {
  switch (workerPhase(state)) {
    case 'working':
    case 'completed':
      return 'success'
    case 'failed':
      return 'danger'
    case 'blocked':
      return 'warning'
    default:
      return 'neutral'
  }
}

/**
 * Worker activity, drawn unlike item status so the two never read as one: running workers get a
 * green-tinted live pill with a Spinner, failures a solid red Badge, finished ones a quiet green
 * check, blocked an amber clock and idle a muted ring. `text` is "N state", or the state alone.
 */
export function workerChip(state: string, count?: number): ChipSpec {
  const text = count === undefined ? state : `${count} ${state}`
  switch (workerPhase(state)) {
    case 'working':
      return { kind: 'pill', tone: 'success', glyph: '', text, live: true }
    case 'failed':
      return { kind: 'badge', tone: 'danger', text }
    case 'completed':
      return { kind: 'pill', tone: 'success', glyph: '✓', text }
    case 'blocked':
      return { kind: 'pill', tone: 'warning', glyph: '◷', text }
    default:
      return { kind: 'pill', tone: 'muted', glyph: '○', text }
  }
}

export type LaneKey = 'needs_you' | 'in_progress' | 'waiting' | 'planned'

export const KPI_LANES: readonly { key: LaneKey; label: string; glyph: string; tone: Tone }[] = [
  { key: 'needs_you', label: 'Needs you', glyph: '●', tone: 'warning' },
  { key: 'in_progress', label: 'In progress', glyph: '◐', tone: 'success' },
  { key: 'waiting', label: 'Waiting', glyph: '◷', tone: 'accent' },
  { key: 'planned', label: 'Planned', glyph: '○', tone: 'neutral' }
]

export interface LaneStyle {
  active: boolean
  border: true | Tone
  background: 'none' | 'muted' | Tone
  /** Count colour; 'muted' for an empty lane. */
  countTone: Tone | 'muted'
  glyphTone: Tone | 'muted'
}

/**
 * A KPI lane tile. A lane with work lights up in its own colour (amber needs you and green in
 * progress: tone hairline, 10–14% tint and a coloured count; waiting: a brighter hairline over a
 * lifted surface; planned: a muted surface), while an empty lane recedes to a plain hairline and a
 * muted count, keeping only its small glyph so the four lanes stay recognisable at a glance.
 */
export function laneStyle(tone: Tone, count: number): LaneStyle {
  const glyphTone: Tone | 'muted' = tone === 'neutral' || tone === 'accent' ? 'muted' : tone
  if (count <= 0) return { active: false, border: true, background: 'none', countTone: 'muted', glyphTone }
  switch (tone) {
    case 'warning':
    case 'success':
    case 'danger':
      return { active: true, border: tone, background: tone, countTone: tone, glyphTone: tone }
    case 'accent':
      return { active: true, border: 'accent', background: 'accent', countTone: 'neutral', glyphTone: 'neutral' }
    default:
      return { active: true, border: true, background: 'muted', countTone: 'neutral', glyphTone: 'neutral' }
  }
}

/** Items touched within this window of the last refresh count as recently active. */
export const FRESH_MS = 60 * 60_000

export type Freshness = 'live' | 'recent' | 'stale'

/** 'live' while a worker runs, 'recent' within FRESH_MS of `now`, otherwise 'stale'. */
export function activityFreshness(item: ItemSummary, now: number): Freshness {
  if (liveWorkers(item) > 0) return 'live'
  if (item.lastActivityAt !== null && now - item.lastActivityAt <= FRESH_MS) return 'recent'
  return 'stale'
}

/** How many of the item's workers run right now. */
export function liveWorkers(item: ItemSummary): number {
  return item.workers.reduce((n, w) => (workerPhase(w.state) === 'working' ? n + 1 : n), 0)
}

/** Card hairline: amber when it needs you, green while a worker runs on open work, else the theme's. */
export function cardBorder(item: ItemSummary): true | Tone {
  if (item.status === 'needs_you') return 'warning'
  if (isOpenStatus(item.status) && liveWorkers(item) > 0) return 'success'
  return true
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
    counts.needs_you > 0 ? 'warning' : counts.in_progress > 0 ? 'success' : counts.open > 0 ? 'neutral' : 'success'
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
