// Bot Items: a right-sidebar workbench over the selected bot's Items. Orca draws it with its own
// controls; all data comes from this plugin's worker (src/worker.ts) through plugin.request and
// the `board.updated` post. No network, DOM or window access here.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  CodeView,
  Collapsible,
  EmptyState,
  Grid,
  Heading,
  IconButton,
  Input,
  Link,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  update,
  type OrcaNode,
  type PanelContext
} from 'orca'
import {
  BOT_STRIP_MAX,
  FILTERS,
  KPI_LANES,
  activityFreshness,
  botAvatarIcons,
  botPillLabel,
  botPillTooltip,
  cardBorder,
  filterCount,
  filterItems,
  laneStyle,
  setupCommand,
  statusChip,
  workerChip,
  type ChipSpec,
  type FilterKey,
  type Tone
} from './items'
import { demoteHeadings, linkLabel, previewMarkdown, urlOfRef } from './markdown'
import './protocol'
import {
  emptyCounts,
  isOpenStatus,
  type ActionKind,
  type ActionRequest,
  type DecisionReply,
  type ItemDetail,
  type ItemEvent,
  type ItemSummary,
  type Snapshot
} from './types'

type ActionMode = 'none' | 'done' | 'cancel' | 'comment' | 'reopen'
type Message = { tone: Tone; text: string }
type DetailState = { loading: boolean; data: ItemDetail | null; error: string | null }

const MAX_CARDS = 80
const EVENTS_SHOWN = 6
const PREVIEW_CHARS = 600
const PREVIEW_LINES = 8
/** Notices are news: show only the newest one, and only for two minutes. */
const NOTICE_TTL_MS = 120_000
const NOTICES_SHOWN = 1
/** Events shown as one quiet line; every other kind is a comment bubble. */
const MICRO_EVENTS = new Set(['status', 'linked', 'made'])

// ---------- state ----------

const snapshot = atom<Snapshot | null>(null)
const loadError = atom<string | null>(null)
const refreshing = atom(false)
/** Target bot during an in-flight switch; keeps `<Select>` locked on the chosen bot and drops stale pushes. */
const pendingBot = atom<string | null>(null)
const filter = atom<FilterKey>('filter', 'open', { persist: 'plugin' })
const query = atom('query', '')
const expanded = atom<number | null>('expanded', null, { persist: 'plugin' })
/** null = automatic: open while the webhook is not set up. */
const setupOpen = atom<boolean | null>('setupOpen', null)
const details = atom<Record<string, DetailState>>({})
const modes = atom<Record<string, ActionMode>>({})
const drafts = atom<Record<string, string>>('drafts', {})
const busy = atom<Record<string, boolean>>({})
const messages = atom<Record<string, Message>>({})
/** Comment bubbles opened past their preview, by `${item}:${eventId}`. */
const openEvents = atom<Record<string, boolean>>({})
const webhookDraft = atom('')
const webhookMessage = atom<Message | null>(null)
const savingWebhook = atom(false)

/** Panel-local per-bot cache & sequence guards, reset on every mount in `setup`. */
let botSnapshots = new Map<string, Snapshot>()
let switchSeq = 0
let refreshInFlight = 0
let detailEpoch = 0
let lastSnapshotJson = ''

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') return err.message
  return String(err)
}

function patch<T>(
  target: typeof details | typeof modes | typeof busy | typeof messages | typeof openEvents,
  key: string,
  value: T
): void {
  update(target as never, (prev: Record<string, T>) => ({ ...prev, [key]: value }))
}

function draftOf(key: string): string {
  return read(drafts)[key] ?? ''
}

function setDraft(key: string, value: string): void {
  update(drafts, (prev) => ({ ...prev, [key]: value }))
}

function clearDrafts(prefix: string): void {
  update(drafts, (prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => !key.startsWith(prefix))))
}

// ---------- worker calls ----------

function resetBotScopedState(): void {
  detailEpoch += 1
  set(expanded, null)
  set(setupOpen, null)
  set(details, {})
  set(modes, {})
  set(drafts, {})
  set(messages, {})
  set(busy, {})
  set(openEvents, {})
  set(webhookMessage, null)
}

function applySnapshot(next: Snapshot): void {
  const waitingFor = read(pendingBot)
  // Drop stale `board.updated` events from the previous bot while switching to a new one.
  if (waitingFor !== null && next.bot !== waitingFor) return

  if (next.bot && next.fetchedAt !== null) {
    botSnapshots.set(next.bot, next)
  }
  if (waitingFor !== null && next.bot === waitingFor) {
    set(pendingBot, null)
  }

  const nextJson = JSON.stringify(next)
  const previous = read(snapshot)
  if (nextJson === lastSnapshotJson && previous !== null) {
    set(loadError, null)
    return
  }
  lastSnapshotJson = nextJson
  set(snapshot, next)
  set(loadError, null)
  if (previous && previous.bot !== next.bot) {
    // Item numbers mean another item on another bot: drop everything tied to the old bot's items.
    resetBotScopedState()
    return
  }
  const open = read(expanded)
  if (open === null) return
  const item = next.items.find((i) => i.number === open)
  const before = previous?.items.find((i) => i.number === open)
  const cached = read(details)[String(open)]?.data
  // Re-read the open item when the bot changed it, so detail and events stay live.
  if (item && cached && (item.version !== cached.version || (before && before.version !== item.version))) {
    void loadDetail(open)
  }
}

async function loadSnapshot(): Promise<void> {
  try {
    applySnapshot(await plugin.request('board.snapshot', {}))
  } catch (err) {
    set(loadError, errorText(err))
  }
}

async function refresh(): Promise<void> {
  refreshInFlight += 1
  set(refreshing, true)
  try {
    applySnapshot(await plugin.request('board.refresh', {}, { timeoutMs: 90_000 }))
  } catch (err) {
    set(loadError, errorText(err))
  } finally {
    refreshInFlight = Math.max(0, refreshInFlight - 1)
    if (refreshInFlight === 0) set(refreshing, false)
  }
}

async function selectBot(bot: string): Promise<void> {
  const target = bot.trim()
  const current = read(snapshot)
  const activeBot = read(pendingBot) ?? current?.bot ?? null
  if (!target || target === activeBot) return

  const seq = ++switchSeq
  if (current?.bot && current.fetchedAt !== null) {
    botSnapshots.set(current.bot, current)
  }
  set(pendingBot, target)
  resetBotScopedState()

  // Optimistically switch the bot switcher and board right away so the control never snaps back
  // while the worker switches. When the worker has already pre-warmed `target` (indicated by
  // `botSummaries[target]`), keep the current body for the ~1 ms RPC round-trip so we don't flash
  // a skeleton right before cached items land.
  if (current) {
    const cached = botSnapshots.get(target)
    const workerWarm = Boolean(current.botSummaries?.[target])
    const summaries = {
      ...(current.botSummaries ?? {}),
      ...(current.bot && current.fetchedAt !== null
        ? {
            [current.bot]: {
              open: current.counts.open,
              needs_you: current.counts.needs_you,
              in_progress: current.counts.in_progress
            }
          }
        : {})
    }
    if (cached) {
      const optimistic: Snapshot = {
        ...cached,
        bots: current.bots,
        botSummaries: summaries,
        pollIntervalSec: current.pollIntervalSec,
        notices: current.notices,
        error: null,
        loading: false
      }
      lastSnapshotJson = JSON.stringify(optimistic)
      set(snapshot, optimistic)
      set(loadError, null)
    } else if (!workerWarm) {
      const optimistic: Snapshot = {
        ...current,
        bot: target,
        botSummaries: summaries,
        items: [],
        counts: emptyCounts(),
        truncated: false,
        fetchedAt: null,
        loading: true,
        error: null,
        actionWebhookConfigured: false,
        actionWebhookPreview: null,
        pending: [],
        setupCommand: setupCommand(target)
      }
      lastSnapshotJson = JSON.stringify(optimistic)
      set(snapshot, optimistic)
      set(loadError, null)
    }
  }

  try {
    const result = await plugin.request('board.selectBot', { bot: target }, { timeoutMs: 90_000 })
    if (seq !== switchSeq) return
    applySnapshot(result)
  } catch (err) {
    if (seq !== switchSeq) return
    set(pendingBot, null)
    if (current) {
      lastSnapshotJson = JSON.stringify(current)
      set(snapshot, current)
    }
    set(loadError, errorText(err))
  }
}

async function loadDetail(number: number): Promise<void> {
  const epoch = detailEpoch
  const key = String(number)
  const prev = read(details)[key]
  patch<DetailState>(details, key, { loading: true, data: prev?.data ?? null, error: null })
  try {
    const data = await plugin.request('board.detail', { number })
    if (epoch !== detailEpoch) return
    patch<DetailState>(details, key, { loading: false, data, error: null })
  } catch (err) {
    if (epoch !== detailEpoch) return
    patch<DetailState>(details, key, { loading: false, data: prev?.data ?? null, error: errorText(err) })
  }
}

function toggleExpanded(number: number): void {
  if (read(expanded) === number) {
    set(expanded, null)
    return
  }
  set(expanded, number)
  void loadDetail(number)
}

async function sendAction(item: ItemSummary, action: ActionKind, fields: Partial<ActionRequest>): Promise<void> {
  const snap = read(snapshot)
  if (!snap?.bot) return
  const key = String(item.number)
  patch(busy, key, true)
  patch<Message | null>(messages, key, null)
  try {
    const result = await plugin.request(
      'board.action',
      { bot: snap.bot, action, itemNumber: item.number, ...fields },
      { timeoutMs: 60_000 }
    )
    applySnapshot(result.snapshot)
    if (result.ok) {
      patch<ActionMode>(modes, key, 'none')
      clearDrafts(`${item.number}:`)
      patch<Message>(messages, key, { tone: 'success', text: 'Sent to the bot. Waiting for it to update the item…' })
    } else {
      patch<Message>(messages, key, { tone: 'danger', text: result.error ?? 'The action was not sent.' })
    }
  } catch (err) {
    patch<Message>(messages, key, { tone: 'danger', text: errorText(err) })
  } finally {
    patch(busy, key, false)
  }
}

async function saveWebhook(clear: boolean): Promise<void> {
  const snap = read(snapshot)
  if (!snap?.bot) return
  set(savingWebhook, true)
  set(webhookMessage, null)
  try {
    const result = await plugin.request('board.webhook.save', { bot: snap.bot, url: clear ? '' : read(webhookDraft) })
    applySnapshot(result.snapshot)
    if (result.ok) {
      set(webhookDraft, '')
      set(webhookMessage, {
        tone: 'success',
        text: clear
          ? `Action Webhook removed for ${snap.bot}.`
          : `Action Webhook saved for ${snap.bot}. Actions are on.`
      })
      if (!clear) set(setupOpen, false)
    } else {
      set(webhookMessage, { tone: 'danger', text: result.error ?? 'Not saved.' })
    }
  } catch (err) {
    set(webhookMessage, { tone: 'danger', text: errorText(err) })
  } finally {
    set(savingWebhook, false)
  }
}

export function setup(ctx: PanelContext): void {
  botSnapshots = new Map()
  switchSeq = 0
  refreshInFlight = 0
  detailEpoch = 0
  lastSnapshotJson = ''
  ctx.subscriptions.push(
    plugin.on('board.updated', (next) => applySnapshot(next)),
    {
      dispose: () => {
        botSnapshots.clear()
        lastSnapshotJson = ''
      }
    }
  )
  void loadSnapshot()
  const open = read(expanded)
  if (open !== null) void loadDetail(open)
}

// ---------- pieces ----------

function botSwitcher(snap: Snapshot, currentBot: string | null) {
  if (snap.bots.length <= 1) return null
  if (snap.bots.length <= BOT_STRIP_MAX) {
    const avatars = botAvatarIcons(snap.bots)
    return (
      <Box
        key="bot-strip"
        direction="row"
        gap="xs"
        wrap
        align="center"
        border
        background="muted"
        radius="md"
        padding="xs"
      >
        {snap.bots.map((b) => {
          const active = b.name === currentBot
          const summary = snap.botSummaries?.[b.name]
          const hasNeedsYou = !b.paused && (summary?.needs_you ?? 0) > 0
          const avatarIcon = avatars.get(b.name) ?? 'rocket'
          return (
            <Button
              key={`bot-${b.name}`}
              size="sm"
              variant={active ? 'solid' : hasNeedsYou ? 'outline' : 'ghost'}
              tone={active ? 'accent' : hasNeedsYou ? 'warning' : 'neutral'}
              icon={b.paused ? 'pause' : avatarIcon}
              tooltip={botPillTooltip(b, summary, active)}
              onPress={() => void selectBot(b.name)}
            >
              {botPillLabel(b, summary)}
            </Button>
          )
        })}
      </Box>
    )
  }
  return (
    <Select
      key="bot-select"
      label="Bot"
      value={currentBot ?? ''}
      options={snap.bots.map((b) => ({ value: b.name, label: b.paused ? `${b.name} (paused)` : b.name }))}
      onChange={(value) => void selectBot(value)}
    />
  )
}

function header(snap: Snapshot) {
  const busyNow = snap.loading || read(refreshing)
  const currentBot = read(pendingBot) ?? snap.bot
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Row gap="xs" align="center" wrap>
          <Heading level={2}>Bot Items</Heading>
          {currentBot ? <Badge tone="neutral">{currentBot}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {busyNow ? <Spinner label="Refreshing" labelHidden /> : null}
          <IconButton icon="refresh" label="Refresh" tooltip="Refresh now" disabled={busyNow} onPress={refresh} />
          <IconButton
            icon="settings"
            label="Action Webhook settings"
            tooltip="Action Webhook settings"
            onPress={() => set(setupOpen, !(read(setupOpen) ?? !snap.actionWebhookConfigured))}
          />
        </Row>
      </Row>
      <Text muted size="xs">
        {snap.fetchedAt !== null ? 'Updated ' : 'Not loaded yet'}
        {snap.fetchedAt !== null ? <RelativeTime at={snap.fetchedAt} /> : null}
        {` · auto-refresh every ${snap.pollIntervalSec}s`}
      </Text>
      {botSwitcher(snap, currentBot)}
    </Stack>
  )
}

/** Text in a tone, or muted; Orca's Text takes `muted` rather than a 'muted' tone. */
function toned(tone: Tone | 'muted'): { tone?: Tone; muted?: boolean } {
  return tone === 'muted' ? { muted: true } : { tone }
}

/**
 * One status or worker pill (see ChipSpec in items.ts). Badges are Orca's own; pills are a
 * hairline Box with a glyph, or for running workers a green-tinted Box with a Spinner. The label
 * is its own Text so it reads (and is found) as exactly "In progress" or "1 working". Non-live
 * pills are hairline with no tint; only a live pill is tone-bordered and tinted.
 */
function chip(spec: ChipSpec, key: string) {
  if (spec.kind === 'badge') {
    return (
      <Badge key={key} tone={spec.tone}>
        {spec.text}
      </Badge>
    )
  }
  const tone = toned(spec.tone)
  return (
    <Box
      key={key}
      direction="row"
      gap="xs"
      align="center"
      shrink={false}
      radius="full"
      paddingX="sm"
      border={spec.live && spec.tone !== 'muted' ? spec.tone : true}
      background={spec.live && spec.tone !== 'muted' ? spec.tone : 'none'}
    >
      {spec.live ? <Spinner label={spec.text} labelHidden /> : null}
      {spec.glyph ? (
        <Text size="xs" {...tone}>
          {spec.glyph}
        </Text>
      ) : null}
      <Text size="xs" weight="medium" {...tone}>
        {spec.text}
      </Text>
    </Box>
  )
}

/**
 * A KPI lane tile: glyph + label on top, the count below. Lanes with work light up in their own
 * colour; empty lanes recede (see laneStyle in items.ts).
 */
function kpi(lane: (typeof KPI_LANES)[number], value: number) {
  const s = laneStyle(lane.tone, value)
  return (
    <Box
      key={`kpi-${lane.key}`}
      border={s.border}
      background={s.background}
      radius="md"
      padding="xs"
      paddingX="sm"
      gap="none"
      minWidth={0}
    >
      <Row gap="xs" align="center">
        <Text size="xs" {...toned(s.glyphTone)}>
          {lane.glyph}
        </Text>
        <Box grow shrink minWidth={0}>
          <Text size="xs" truncate weight={s.active ? 'medium' : 'regular'} muted={!s.active}>
            {lane.label}
          </Text>
        </Box>
      </Row>
      <Text size="md" weight="semibold" {...toned(s.countTone)}>
        {String(value)}
      </Text>
    </Box>
  )
}

function summary(snap: Snapshot) {
  const c = snap.counts
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Text weight="semibold">{`${c.open} unclosed`}</Text>
        <Text size="xs" muted>{`${c.done} done · ${c.canceled} canceled`}</Text>
      </Row>
      <Grid columns={4} gap="xs">
        {KPI_LANES.map((lane) => kpi(lane, c[lane.key]))}
      </Grid>
    </Stack>
  )
}

function setupSection(snap: Snapshot) {
  if (!snap.bot) return null
  const configured = snap.actionWebhookConfigured
  const open = read(setupOpen) ?? !configured
  const message = read(webhookMessage)
  const saving = read(savingWebhook)
  // Once set up, the section stays out of the way until the settings button asks for it.
  const shown = !configured || open
  if (!shown && !message) return null
  return (
    <Stack gap="xs">
      {shown ? (
        <Collapsible
          title="Action Webhook"
          description={configured ? `On · ${snap.actionWebhookPreview ?? ''}` : 'Not set up · actions are off'}
          open={open}
          onChange={(next) => set(setupOpen, next)}
        >
          <Stack gap="sm">
            {configured ? (
              <Text size="sm">{`Actions go to ${snap.bot}'s webhook automation (${snap.actionWebhookPreview ?? ''}). Paste a new URL to replace it.`}</Text>
            ) : (
              <Stack gap="xs">
                <Text size="sm" weight="medium">{`Turn on actions for ${snap.bot} in two steps:`}</Text>
                <Text size="sm">1. Run this once in a terminal. It creates a webhook automation for the bot:</Text>
                {snap.setupCommand ? (
                  <CodeView code={snap.setupCommand} language="bash" wrap label="Setup command" />
                ) : null}
                <Text size="sm">2. On the new automation's card in Orca, press Copy URL and paste it here.</Text>
              </Stack>
            )}
            <Input
              label="Action webhook URL"
              type="password"
              placeholder="https://…"
              value={read(webhookDraft)}
              onChange={(value) => set(webhookDraft, value)}
              onSubmit={() => void saveWebhook(false)}
            />
            <Row gap="xs" wrap>
              <Button
                size="sm"
                icon="check"
                disabled={saving || !read(webhookDraft).trim()}
                onPress={() => saveWebhook(false)}
              >
                Save webhook
              </Button>
              {configured ? (
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  icon="delete"
                  disabled={saving}
                  onPress={() => saveWebhook(true)}
                >
                  Remove
                </Button>
              ) : null}
            </Row>
            <Text size="xs" muted>
              The URL is stored encrypted in this plugin's secrets. It is never shown again or written to logs.
            </Text>
          </Stack>
        </Collapsible>
      ) : null}
      {message ? (
        <Text tone={message.tone} size="sm">
          {message.text}
        </Text>
      ) : null}
    </Stack>
  )
}

function workerBadges(item: ItemSummary) {
  const byState = new Map<string, number>()
  for (const w of item.workers) byState.set(w.state, (byState.get(w.state) ?? 0) + 1)
  return [...byState.entries()].map(([state, n]) => chip(workerChip(state, n), `w-${state}`))
}

/** A label that already says it is the recommendation ("采纳推荐：…", "Recommended: …") needs no caption. */
const SAYS_RECOMMENDED = /推荐|recommend/i

/**
 * One reply option, as a choice card: the full option text spans the card (a wrapping Text, since
 * a Button label never wraps and long CJK or tokens like VIS_CLOUD_API_BASE would overflow the
 * sidebar), then a footer strip with a quiet "Recommended" caption on the left and a short
 * "Choose" Button on the right. The recommended card gets an amber hairline and a solid amber
 * Button that match the decision panel; `accent` draws stark white in Orca's dark theme.
 */
function optionCard(item: ItemSummary, question: string, r: DecisionReply, key: string, canAct: boolean) {
  const name = `Choose “${r.label}”${r.recommended ? ' (recommended)' : ''}`
  const caption = r.recommended && !SAYS_RECOMMENDED.test(r.label)
  return (
    <Box
      key={key}
      border={r.recommended ? 'warning' : true}
      background="card"
      radius="md"
      padding="sm"
      gap="xs"
      maxWidth="100%"
    >
      <Box minWidth={0} gap="none">
        <Text size="sm" weight={r.recommended ? 'medium' : 'regular'}>
          {r.label}
        </Text>
        {r.detail ? (
          <Text size="xs" muted>
            {r.detail}
          </Text>
        ) : null}
      </Box>
      <Box direction="row" justify="between" align="center" gap="xs" wrap minWidth={0}>
        <Box grow shrink minWidth={0}>
          {caption ? (
            <Text size="xs" weight="medium" tone="warning">
              ★ Recommended
            </Text>
          ) : null}
        </Box>
        <Box shrink={false}>
          <Button
            key={`pick-${key}`}
            size="xs"
            variant={r.recommended ? 'solid' : 'outline'}
            tone={r.recommended ? 'warning' : 'neutral'}
            icon="check"
            tooltip={name}
            disabled={!canAct}
            onPress={() => sendAction(item, 'answer_decision', { decisionQuestion: question, selectedOption: r.label })}
          >
            Choose
          </Button>
        </Box>
      </Box>
    </Box>
  )
}

function decisionsBlock(item: ItemSummary, canAct: boolean) {
  const question = item.question
  if (item.status !== 'needs_you' || !question) return null
  const total = question.decisions.length
  return (
    <Box border="warning" background="warning" radius="md" padding="sm" gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text weight="semibold" tone="warning">
          Needs your decision
        </Text>
        {total > 1 ? <Text size="xs" muted>{`${total} questions`}</Text> : null}
      </Row>
      {total === 0 && question.gist ? <Text size="sm">{question.gist}</Text> : null}
      {question.decisions.flatMap((decision, qi) => {
        const replyKey = `${item.number}:reply:${qi}`
        const reply = draftOf(replyKey)
        const send = () =>
          reply.trim()
            ? sendAction(item, 'answer_decision', { decisionQuestion: decision.question, replyText: reply })
            : undefined
        const group = (
          <Stack key={`q-${qi}`} gap="xs">
            {total > 1 ? (
              <Text size="xs" weight="semibold" muted>{`QUESTION ${qi + 1} OF ${total}`}</Text>
            ) : null}
            <Text size="sm" weight="semibold">
              {decision.question}
            </Text>
            {decision.replies.map((r, ri) => optionCard(item, decision.question, r, `r-${qi}-${ri}`, canAct))}
            <Box direction="row" align="center" gap="xs" wrap minWidth={0}>
              <Box grow shrink minWidth={140}>
                <Input
                  label={`Your own reply to question ${qi + 1}`}
                  labelHidden
                  placeholder="Or write your own reply…"
                  value={reply}
                  disabled={!canAct}
                  onChange={(value) => setDraft(replyKey, value)}
                  onSubmit={send}
                />
              </Box>
              <Box shrink={false}>
                <Button
                  key={`send-${qi}`}
                  size="sm"
                  variant="outline"
                  icon="upload"
                  tooltip={total > 1 ? `Send your reply to question ${qi + 1}` : 'Send your reply'}
                  disabled={!canAct || !reply.trim()}
                  onPress={send}
                >
                  Send
                </Button>
              </Box>
            </Box>
          </Stack>
        )
        return qi > 0 ? [<Separator key={`qs-${qi}`} />, group] : [group]
      })}
    </Box>
  )
}

function actionForm(item: ItemSummary, mode: ActionMode, canAct: boolean) {
  const n = item.number
  const back = () => patch<ActionMode>(modes, String(n), 'none')
  switch (mode) {
    case 'done': {
      const note = draftOf(`${n}:note`)
      return (
        <Stack gap="xs">
          <Input
            label="Done note (optional)"
            placeholder="What was delivered?"
            value={note}
            onChange={(v) => setDraft(`${n}:note`, v)}
          />
          <Row gap="xs">
            <Button
              size="sm"
              tone="success"
              icon="check"
              disabled={!canAct}
              onPress={() => sendAction(item, 'done', { note })}
            >
              Confirm done
            </Button>
            <Button size="sm" variant="ghost" onPress={back}>
              Back
            </Button>
          </Row>
        </Stack>
      )
    }
    case 'cancel': {
      const reason = draftOf(`${n}:reason`)
      return (
        <Callout tone="danger" title={`Cancel #${n}?`} icon="warning">
          <Stack gap="xs">
            <Text size="sm">This closes the item as canceled. The bot stops working on it.</Text>
            <Input
              label="Reason (required)"
              placeholder="Why is it dropped?"
              value={reason}
              invalid={reason.length > 0 && !reason.trim()}
              onChange={(v) => setDraft(`${n}:reason`, v)}
            />
            <Row gap="xs">
              <Button
                size="sm"
                tone="danger"
                icon="close"
                disabled={!canAct || !reason.trim()}
                onPress={() => sendAction(item, 'cancel', { reason })}
              >
                Confirm cancel
              </Button>
              <Button size="sm" variant="ghost" onPress={back}>
                Keep item
              </Button>
            </Row>
          </Stack>
        </Callout>
      )
    }
    case 'comment': {
      const text = draftOf(`${n}:comment`)
      return (
        <Stack gap="xs">
          <Textarea
            label="Comment"
            placeholder="Tell the bot something about this item…"
            rows={3}
            value={text}
            onChange={(v) => setDraft(`${n}:comment`, v)}
          />
          <Row gap="xs">
            <Button
              size="sm"
              icon="upload"
              disabled={!canAct || !text.trim()}
              onPress={() => sendAction(item, 'comment', { text })}
            >
              Send comment
            </Button>
            <Button size="sm" variant="ghost" onPress={back}>
              Back
            </Button>
          </Row>
        </Stack>
      )
    }
    case 'reopen': {
      const note = draftOf(`${n}:reopen`)
      return (
        <Stack gap="xs">
          <Input
            label="Why reopen? (optional)"
            placeholder="What still needs doing?"
            value={note}
            onChange={(v) => setDraft(`${n}:reopen`, v)}
          />
          <Row gap="xs">
            <Button size="sm" icon="refresh" disabled={!canAct} onPress={() => sendAction(item, 'reopen', { note })}>
              Confirm reopen
            </Button>
            <Button size="sm" variant="ghost" onPress={back}>
              Back
            </Button>
          </Row>
        </Stack>
      )
    }
    default:
      return null
  }
}

function actionBar(item: ItemSummary, snap: Snapshot, isPending: boolean) {
  const key = String(item.number)
  const mode = read(modes)[key] ?? 'none'
  const sending = read(busy)[key] === true
  const configured = snap.actionWebhookConfigured
  const canAct = configured && !sending && !isPending
  const open = isOpenStatus(item.status)
  const choose = (next: ActionMode) => patch<ActionMode>(modes, key, mode === next ? 'none' : next)
  const message = read(messages)[key]
  return (
    <Stack gap="xs">
      {decisionsBlock(item, canAct)}
      {!configured ? (
        <Text size="xs" muted>
          Actions are off until the Action Webhook is set up (see Action Webhook above).
        </Text>
      ) : isPending ? (
        <Text size="xs" muted>
          Actions unlock once the bot updates this item.
        </Text>
      ) : null}
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" wrap align="center">
          {open ? (
            <Button
              size="sm"
              variant={mode === 'done' ? 'solid' : 'outline'}
              icon="check"
              disabled={!canAct}
              onPress={() => choose('done')}
            >
              Mark done
            </Button>
          ) : (
            <Button
              size="sm"
              variant={mode === 'reopen' ? 'solid' : 'outline'}
              icon="refresh"
              disabled={!canAct}
              onPress={() => choose('reopen')}
            >
              Reopen
            </Button>
          )}
          <Button
            size="sm"
            variant={mode === 'comment' ? 'solid' : 'outline'}
            icon="edit"
            disabled={!canAct}
            onPress={() => choose('comment')}
          >
            Comment
          </Button>
          {sending ? <Spinner label="Sending" labelHidden /> : null}
        </Row>
        {open ? (
          <Button
            size="sm"
            variant="ghost"
            tone="danger"
            icon="close"
            disabled={!canAct}
            onPress={() => choose('cancel')}
          >
            Cancel item
          </Button>
        ) : null}
      </Row>
      {actionForm(item, mode, canAct)}
      {message ? (
        <Text tone={message.tone} size="sm">
          {message.text}
        </Text>
      ) : null}
    </Stack>
  )
}

function zoneLabel(text: string) {
  return (
    <Text size="xs" weight="semibold" muted>
      {text}
    </Text>
  )
}

/** A link ref as people read it: a worker's title, or the ref without its `kind:` prefix. */
function refLabel(ref: string, item: ItemSummary): string {
  const colon = ref.indexOf(':')
  const kind = colon > 0 ? ref.slice(0, colon) : ''
  const id = colon > 0 ? ref.slice(colon + 1) : ref
  if (kind === 'dispatch') return item.workers.find((w) => w.ref === id)?.title ?? `worker ${id}`
  return id
}

function linkChip(key: string, url: string, label: string) {
  return (
    <Box key={key} border radius="full" paddingX="sm" maxWidth="100%">
      <Link href={url}>{label}</Link>
    </Box>
  )
}

/** A status event that changed nothing (`Needs you → Needs you`, no note) is noise. */
function isNoise(e: ItemEvent): boolean {
  return e.kind === 'status' && e.from != null && e.from === e.to && !e.note
}

function eventTime(e: ItemEvent) {
  return e.at !== null ? <RelativeTime at={e.at} format="short" /> : null
}

function microEvent(e: ItemEvent, item: ItemSummary) {
  const refs = e.kind === 'linked' ? (e.links ?? []) : []
  const body: OrcaNode =
    refs.length > 0
      ? [
          'Linked ',
          ...refs.map((ref, i) => {
            const url = urlOfRef(ref)
            const sep = i > 0 ? ', ' : ''
            if (!url) return `${sep}${refLabel(ref, item)}`
            return [
              sep,
              <Link key={`l-${i}`} href={url}>
                {linkLabel(url)}
              </Link>
            ]
          })
        ]
      : e.text
  return (
    <Text key={`ev-${e.id}`} size="xs" muted>
      {body}
      {` · ${e.actor}`}
      {e.at !== null ? ' · ' : ''}
      {eventTime(e)}
    </Text>
  )
}

function commentBubble(e: ItemEvent, item: ItemSummary) {
  const key = `${item.number}:${e.id}`
  const open = read(openEvents)[key] === true
  const preview = previewMarkdown(e.text, PREVIEW_CHARS, PREVIEW_LINES)
  return (
    <Box key={`ev-${e.id}`} background="muted" radius="md" padding="sm" gap="xs">
      <Text size="xs" muted>
        {`${e.actor} · ${e.kind}`}
        {e.at !== null ? ' · ' : ''}
        {eventTime(e)}
      </Text>
      {e.text ? <Markdown content={demoteHeadings(open ? e.text : preview.text)} /> : null}
      {preview.clipped ? (
        <Row justify="end">
          <Button
            size="xs"
            variant="ghost"
            icon={open ? 'collapse' : 'expand'}
            onPress={() => patch(openEvents, key, !open)}
          >
            {open ? 'Show less' : 'Show more'}
          </Button>
        </Row>
      ) : null}
    </Box>
  )
}

function specZone(data: ItemDetail) {
  if (!data.description && !data.doneMeans) return null
  return (
    <Stack gap="xs">
      {data.description ? zoneLabel('DESCRIPTION') : null}
      {data.description ? <Markdown content={demoteHeadings(data.description)} /> : null}
      {data.doneMeans ? (
        <Callout tone="success" icon="check" title="Done means">
          <Markdown content={demoteHeadings(data.doneMeans)} />
        </Callout>
      ) : null}
    </Stack>
  )
}

function executionZone(item: ItemSummary, data: ItemDetail | null) {
  const refs = (data?.links ?? []).filter((l) => l.kind !== 'dispatch')
  if (item.workers.length === 0 && refs.length === 0) return null
  return (
    <Stack gap="xs">
      {item.workers.length > 0 ? zoneLabel(`WORKERS · ${item.workers.length}`) : null}
      {item.workers.map((w) => (
        <Box key={`wk-${w.ref}`} direction="row" gap="xs" align="start">
          <Box shrink={false}>{chip(workerChip(w.state), `wks-${w.ref}`)}</Box>
          <Box grow shrink minWidth={0}>
            <Text size="sm">{w.title}</Text>
          </Box>
        </Box>
      ))}
      {refs.length > 0 ? zoneLabel('LINKS') : null}
      {refs.length > 0 ? (
        <Row gap="xs" wrap>
          {refs.map((l, i) => {
            const url = urlOfRef(l.ref)
            return url ? (
              linkChip(`lk-${i}`, url, l.title ?? linkLabel(url))
            ) : (
              <Badge key={`lk-${i}`} tone="neutral">
                {l.title ?? refLabel(l.ref, item)}
              </Badge>
            )
          })}
        </Row>
      ) : null}
    </Stack>
  )
}

function activityZone(item: ItemSummary, data: ItemDetail | null) {
  const events = (data?.events ?? [])
    .filter((e) => !isNoise(e))
    .slice(-EVENTS_SHOWN)
    .reverse()
  if (events.length === 0) return null
  return (
    <Stack gap="xs">
      {zoneLabel('ACTIVITY')}
      {events.map((e) => (MICRO_EVENTS.has(e.kind) ? microEvent(e, item) : commentBubble(e, item)))}
    </Stack>
  )
}

function detailView(item: ItemSummary, snap: Snapshot, isPending: boolean) {
  const state = read(details)[String(item.number)]
  const data = state?.data ?? null
  // Zones (d) spec, (e) execution, (f) activity, each behind a Separator when present.
  const zones = [data ? specZone(data) : null, executionZone(item, data), activityZone(item, data)]
  return (
    <Stack gap="md">
      <Separator />
      {actionBar(item, snap, isPending)}
      {state?.loading && !data ? <Skeleton lines={3} label="Loading details" /> : null}
      {state?.error ? (
        <Row gap="xs" align="center" wrap>
          <Text tone="danger" size="sm">{`Details failed: ${state.error}`}</Text>
          <Button size="xs" variant="ghost" onPress={() => loadDetail(item.number)}>
            Retry
          </Button>
        </Row>
      ) : null}
      {zones.flatMap((zone, i) =>
        zone ? [<Separator key={`sep-${i}`} />, <Box key={`zone-${i}`}>{zone}</Box>] : []
      )}
    </Stack>
  )
}

function itemCard(item: ItemSummary, snap: Snapshot) {
  const isOpen = read(expanded) === item.number
  const pending = snap.pending.find((p) => p.itemNumber === item.number)
  const firstQuestion = item.question?.decisions[0]?.question ?? item.question?.gist ?? null
  // Freshness is measured against the last refresh, so it is stable between polls.
  const fresh = activityFreshness(item, snap.fetchedAt ?? Date.now())
  return (
    <Box
      key={`item-${item.number}`}
      border={cardBorder(item)}
      background="card"
      radius="lg"
      padding="sm"
      paddingX="md"
      gap="xs"
    >
      <Row justify="between" align="start" gap="xs">
        <Box grow shrink minWidth={0}>
          <Text weight="semibold">{`#${item.number} ${item.title}`}</Text>
        </Box>
        <IconButton
          icon={isOpen ? 'collapse' : 'expand'}
          label={isOpen ? `Hide #${item.number}` : `Open #${item.number}`}
          variant="ghost"
          size="sm"
          onPress={() => toggleExpanded(item.number)}
        />
      </Row>
      <Row gap="xs" wrap align="center">
        {chip(statusChip(item.status), `status-${item.number}`)}
        {pending ? chip({ kind: 'pill', tone: 'warning', glyph: '◷', text: 'Pending bot update…' }, 'pending') : null}
        {item.chatTitle ? <Badge tone="neutral">{item.chatTitle}</Badge> : null}
        {workerBadges(item)}
        {item.lastActivityAt !== null ? (
          <Text size="xs" {...(fresh === 'live' ? { tone: 'success' as const } : { muted: fresh === 'stale' })}>
            {fresh === 'live' ? '● Active ' : 'Active '}
            <RelativeTime at={item.lastActivityAt} format="short" />
          </Text>
        ) : null}
      </Row>
      {!isOpen && item.status === 'needs_you' && firstQuestion ? (
        <Text tone="warning" size="sm" truncate>
          {`Needs you: ${firstQuestion}`}
        </Text>
      ) : null}
      {pending ? (
        <Text size="xs" muted>
          {`${pending.summary} sent `}
          <RelativeTime at={pending.sentAt} />
          {'; waiting for the bot to update the item.'}
        </Text>
      ) : null}
      {item.waitNote ? <Text size="xs" muted>{`Waiting on: ${item.waitNote}`}</Text> : null}
      {item.closeNote && !isOpenStatus(item.status) ? (
        <Text size="xs" muted>
          {item.closeNote}
        </Text>
      ) : null}
      {isOpen ? detailView(item, snap, pending !== undefined) : null}
    </Box>
  )
}

function itemList(snap: Snapshot, active: FilterKey) {
  const visible = filterItems(snap.items, active, read(query))
  if (visible.length === 0) {
    const searching = read(query).trim().length > 0
    return (
      <EmptyState
        icon={searching ? 'search' : 'check'}
        title={searching ? 'No matching items' : active === 'closed' ? 'Nothing closed yet' : 'Nothing here'}
        description={
          searching
            ? 'Try another #number or keyword.'
            : active === 'needs_you'
              ? 'No item is waiting for you.'
              : active === 'open'
                ? 'Every item is closed.'
                : 'This bot has no items yet.'
        }
      />
    )
  }
  const shown = visible.slice(0, MAX_CARDS)
  return (
    <Stack gap="md">
      {shown.map((item) => itemCard(item, snap))}
      {visible.length > shown.length ? (
        <Text size="xs" muted>{`Showing ${shown.length} of ${visible.length}. Search to narrow it down.`}</Text>
      ) : null}
    </Stack>
  )
}

function listSection(snap: Snapshot) {
  const active = read(filter)
  return (
    <Stack gap="sm">
      <Input
        label="Search items"
        labelHidden
        type="search"
        placeholder="Search #number or keyword"
        value={read(query)}
        onChange={(value) => set(query, value)}
      />
      <Tabs label="Item filter" value={active} onChange={(value) => set(filter, value as FilterKey)}>
        {FILTERS.map((f) => (
          <Tab key={`tab-${f.key}`} value={f.key} label={`${f.label} ${filterCount(snap.items, f.key)}`}>
            {f.key === active ? itemList(snap, f.key) : null}
          </Tab>
        ))}
      </Tabs>
      {snap.truncated ? (
        <Text size="xs" muted>
          Only the most recent items are shown.
        </Text>
      ) : null}
    </Stack>
  )
}

// ---------- panel ----------

function visibleNotices(snap: Snapshot) {
  const now = Date.now()
  return snap.notices.filter((n) => now - n.at < NOTICE_TTL_MS).slice(0, NOTICES_SHOWN)
}

export default function Panel() {
  const snap = read(snapshot)
  const failure = read(loadError)
  if (!snap) {
    return failure ? (
      <Callout tone="danger" title="Bot Items could not load" icon="error">
        <Stack gap="xs">
          <Text size="sm">{failure}</Text>
          <Button size="sm" icon="refresh" onPress={refresh}>
            Retry
          </Button>
        </Stack>
      </Callout>
    ) : (
      <Stack gap="sm">
        <Heading level={2}>Bot Items</Heading>
        <Skeleton lines={4} label="Loading items" />
      </Stack>
    )
  }
  const error = snap.error ?? failure
  return (
    <Stack gap="md">
      {header(snap)}
      {error ? (
        <Callout tone="danger" title="Refresh failed" icon="error">
          <Stack gap="xs">
            <Text size="sm">{error}</Text>
            <Row gap="xs" align="center" wrap>
              <Button size="sm" icon="refresh" disabled={read(refreshing)} onPress={refresh}>
                Retry
              </Button>
              {snap.fetchedAt !== null ? (
                <Text size="xs" muted>
                  Showing the last good data.
                </Text>
              ) : null}
            </Row>
          </Stack>
        </Callout>
      ) : null}
      {visibleNotices(snap).map((n) => (
        <Text key={`notice-${n.id}`} size="xs" tone={n.tone}>
          {n.text}
        </Text>
      ))}
      {!snap.bot ? (
        snap.fetchedAt !== null ? (
          <EmptyState icon="layers" title="No bots yet" description="Create a bot in Orca, then refresh." />
        ) : null
      ) : snap.loading && snap.fetchedAt === null ? (
        <Skeleton lines={4} label={`Loading ${snap.bot} items`} />
      ) : (
        <Stack gap="md">
          {summary(snap)}
          {setupSection(snap)}
          {listSection(snap)}
        </Stack>
      )}
    </Stack>
  )
}
