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
  type PanelContext
} from 'orca'
import { FILTERS, STATUS_META, filterCount, filterItems, workerTone, type FilterKey, type Tone } from './items'
import './protocol'
import {
  isOpenStatus,
  type ActionKind,
  type ActionRequest,
  type ItemDetail,
  type ItemSummary,
  type Snapshot
} from './types'

type ActionMode = 'none' | 'done' | 'cancel' | 'comment' | 'reopen'
type Message = { tone: Tone; text: string }
type DetailState = { loading: boolean; data: ItemDetail | null; error: string | null }

const MAX_CARDS = 80
const EVENTS_SHOWN = 6

// ---------- state ----------

const snapshot = atom<Snapshot | null>(null)
const loadError = atom<string | null>(null)
const refreshing = atom(false)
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
const webhookDraft = atom('')
const webhookMessage = atom<Message | null>(null)
const savingWebhook = atom(false)

function errorText(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') return err.message
  return String(err)
}

function patch<T>(target: typeof details | typeof modes | typeof busy | typeof messages, key: string, value: T): void {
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

function applySnapshot(next: Snapshot): void {
  const previous = read(snapshot)
  set(snapshot, next)
  set(loadError, null)
  if (previous && previous.bot !== next.bot) {
    // Item numbers mean another item on another bot: drop everything tied to the old bot's items.
    set(expanded, null)
    set(details, {})
    set(modes, {})
    set(drafts, {})
    set(messages, {})
    set(busy, {})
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
  set(refreshing, true)
  try {
    applySnapshot(await plugin.request('board.refresh', {}, { timeoutMs: 90_000 }))
  } catch (err) {
    set(loadError, errorText(err))
  } finally {
    set(refreshing, false)
  }
}

async function selectBot(bot: string): Promise<void> {
  set(expanded, null)
  set(details, {})
  set(refreshing, true)
  try {
    applySnapshot(await plugin.request('board.selectBot', { bot }, { timeoutMs: 90_000 }))
  } catch (err) {
    set(loadError, errorText(err))
  } finally {
    set(refreshing, false)
  }
}

async function loadDetail(number: number): Promise<void> {
  const key = String(number)
  const prev = read(details)[key]
  patch<DetailState>(details, key, { loading: true, data: prev?.data ?? null, error: null })
  try {
    const data = await plugin.request('board.detail', { number })
    patch<DetailState>(details, key, { loading: false, data, error: null })
  } catch (err) {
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
  ctx.subscriptions.push(plugin.on('board.updated', (next) => applySnapshot(next)))
  void loadSnapshot()
  const open = read(expanded)
  if (open !== null) void loadDetail(open)
}

// ---------- pieces ----------

function header(snap: Snapshot) {
  const busyNow = snap.loading || read(refreshing)
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Bot Items</Heading>
          {snap.bot ? <Badge tone="accent">{snap.bot}</Badge> : null}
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
      {snap.bots.length > 1 ? (
        <Select
          label="Bot"
          value={snap.bot ?? ''}
          options={snap.bots.map((b) => ({ value: b.name, label: b.paused ? `${b.name} (paused)` : b.name }))}
          onChange={(value) => void selectBot(value)}
        />
      ) : null}
    </Stack>
  )
}

function kpi(label: string, value: number, tone: Tone) {
  return (
    <Box key={`kpi-${label}`} border={value > 0 && tone !== 'neutral' ? tone : true} radius="md" padding="xs">
      <Stack gap="none">
        <Text weight="semibold" tone={value > 0 ? tone : 'neutral'}>
          {String(value)}
        </Text>
        <Text size="xs" muted>
          {label}
        </Text>
      </Stack>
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
        {kpi('Needs you', c.needs_you, 'warning')}
        {kpi('In progress', c.in_progress, 'accent')}
        {kpi('Waiting', c.waiting, 'neutral')}
        {kpi('Planned', c.planned, 'neutral')}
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
  return (
    <Stack gap="xs">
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
  return [...byState.entries()].map(([state, n]) => (
    <Badge key={`w-${state}`} tone={workerTone(state)}>{`${n} ${state}`}</Badge>
  ))
}

function decisionsBlock(item: ItemSummary, canAct: boolean) {
  const question = item.question
  if (item.status !== 'needs_you' || !question) return null
  return (
    <Box border="warning" radius="md" padding="sm">
      <Stack gap="sm">
        <Text weight="semibold" tone="warning">
          Needs your decision
        </Text>
        {question.decisions.length === 0 && question.gist ? <Text size="sm">{question.gist}</Text> : null}
        {question.decisions.map((decision, qi) => {
          const replyKey = `${item.number}:reply:${qi}`
          const reply = draftOf(replyKey)
          return (
            <Stack key={`q-${qi}`} gap="xs">
              <Text size="sm" weight="medium">
                {decision.question}
              </Text>
              {decision.replies.map((r, ri) => (
                <Stack key={`r-${qi}-${ri}`} gap="none">
                  <Button
                    size="sm"
                    variant={r.recommended ? 'solid' : 'outline'}
                    tone={r.recommended ? 'accent' : 'neutral'}
                    icon={r.recommended ? 'star' : 'next'}
                    disabled={!canAct}
                    onPress={() =>
                      sendAction(item, 'answer_decision', {
                        decisionQuestion: decision.question,
                        selectedOption: r.label
                      })
                    }
                  >
                    {r.recommended ? `${r.label} (recommended)` : r.label}
                  </Button>
                  {r.detail ? (
                    <Text size="xs" muted>
                      {r.detail}
                    </Text>
                  ) : null}
                </Stack>
              ))}
              <Input
                label={`Your own reply to question ${qi + 1}`}
                labelHidden
                placeholder="Or write your own reply…"
                value={reply}
                disabled={!canAct}
                onChange={(value) => setDraft(replyKey, value)}
                onSubmit={() =>
                  reply.trim()
                    ? sendAction(item, 'answer_decision', { decisionQuestion: decision.question, replyText: reply })
                    : undefined
                }
              />
              <Row justify="end">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canAct || !reply.trim()}
                  onPress={() =>
                    sendAction(item, 'answer_decision', { decisionQuestion: decision.question, replyText: reply })
                  }
                >
                  {`Send reply ${qi + 1}`}
                </Button>
              </Row>
            </Stack>
          )
        })}
      </Stack>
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
      <Row gap="xs" wrap>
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
        {sending ? <Spinner label="Sending" labelHidden /> : null}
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

function detailView(item: ItemSummary, snap: Snapshot, isPending: boolean) {
  const state = read(details)[String(item.number)]
  const data = state?.data ?? null
  const events = data ? data.events.slice(-EVENTS_SHOWN).reverse() : []
  return (
    <Stack gap="sm">
      <Separator />
      {actionBar(item, snap, isPending)}
      {state?.loading && !data ? <Skeleton lines={3} label="Loading details" /> : null}
      {state?.error ? (
        <Row gap="xs" align="center">
          <Text tone="danger" size="sm">{`Details failed: ${state.error}`}</Text>
          <Button size="xs" variant="ghost" onPress={() => loadDetail(item.number)}>
            Retry
          </Button>
        </Row>
      ) : null}
      {data?.description ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold" muted>
            Description
          </Text>
          <Markdown content={data.description} />
        </Stack>
      ) : null}
      {data?.doneMeans ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold" muted>
            Done means
          </Text>
          <Text size="sm">{data.doneMeans}</Text>
        </Stack>
      ) : null}
      {item.workers.length > 0 ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold" muted>
            {`Workers (${item.workers.length})`}
          </Text>
          {item.workers.map((w) => (
            <Row key={`wk-${w.ref}`} gap="xs" align="start">
              <Badge tone={workerTone(w.state)}>{w.state}</Badge>
              <Text size="sm" truncate>
                {w.title}
              </Text>
            </Row>
          ))}
        </Stack>
      ) : null}
      {data && data.links.length > item.workers.length ? (
        <Text size="xs" muted>
          {`Links: ${data.links
            .filter((l) => l.kind !== 'dispatch')
            .map((l) => l.title ?? l.ref)
            .join(', ')}`}
        </Text>
      ) : null}
      {events.length > 0 ? (
        <Stack gap="xs">
          <Text size="xs" weight="semibold" muted>
            Recent activity
          </Text>
          {events.map((e) => (
            <Stack key={`ev-${e.id}`} gap="none">
              <Text size="xs" muted>
                {`${e.actor} · ${e.kind}`}
                {e.at !== null ? ' · ' : ''}
                {e.at !== null ? <RelativeTime at={e.at} /> : null}
              </Text>
              <Text size="sm">{e.text.length > 400 ? `${e.text.slice(0, 399)}…` : e.text}</Text>
            </Stack>
          ))}
        </Stack>
      ) : null}
    </Stack>
  )
}

function itemCard(item: ItemSummary, snap: Snapshot) {
  const meta = STATUS_META[item.status]
  const isOpen = read(expanded) === item.number
  const pending = snap.pending.find((p) => p.itemNumber === item.number)
  const firstQuestion = item.question?.decisions[0]?.question ?? item.question?.gist ?? null
  return (
    <Box key={`item-${item.number}`} border={item.status === 'needs_you' ? 'warning' : true} radius="md" padding="sm">
      <Stack gap="xs">
        <Text weight="semibold">{`#${item.number} ${item.title}`}</Text>
        <Row gap="xs" wrap align="center">
          <Badge tone={meta.tone}>{meta.label}</Badge>
          {pending ? <Badge tone="accent">Pending bot update…</Badge> : null}
          {item.chatTitle ? <Badge tone="neutral">{item.chatTitle}</Badge> : null}
          {workerBadges(item)}
        </Row>
        {item.status === 'needs_you' && firstQuestion ? (
          <Text tone="warning" size="sm">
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
        <Row justify="between" align="center">
          <Text size="xs" muted>
            {item.lastActivityAt !== null ? 'Active ' : ''}
            {item.lastActivityAt !== null ? <RelativeTime at={item.lastActivityAt} /> : null}
          </Text>
          <Button
            size="xs"
            variant="ghost"
            icon={isOpen ? 'collapse' : 'expand'}
            onPress={() => toggleExpanded(item.number)}
          >
            {isOpen ? `Hide #${item.number}` : `Open #${item.number}`}
          </Button>
        </Row>
        {isOpen ? detailView(item, snap, pending !== undefined) : null}
      </Stack>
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
    <Stack gap="sm">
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
            <Row gap="xs">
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
      {snap.notices.map((n) => (
        <Text key={`notice-${n.id}`} size="xs" tone={n.tone}>
          {n.text}
        </Text>
      ))}
      {!snap.bot ? (
        snap.fetchedAt !== null ? (
          <EmptyState icon="layers" title="No bots yet" description="Create a bot in Orca, then refresh." />
        ) : null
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
