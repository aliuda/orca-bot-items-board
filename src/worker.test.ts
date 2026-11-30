// Runs src/worker.ts's activate(orca) over a mock host, with the CLI, network, clock and timers
// replaced so every refresh and action is deterministic.
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import type { FetchLike } from './action-dispatcher'
import { WEBHOOK_SECRET_KEY } from './action-dispatcher'
import { PENDING_TIMEOUT_MS, PREWARM_DELAY_MS, STATUS_ITEM_ID } from './board'
import {
  BOT,
  boardRoute,
  DECISION_QUESTION,
  FAKE_WEBHOOK,
  fakeRunner,
  OTHER_BOT,
  rawItems,
  rawQuestion,
  T0,
  type Route
} from './fixtures'
import type { BoardDeps } from './board'
import * as main from './worker'

type Timer = { fn: () => void; ms: number }

function harness(
  options: { route?: Route; items?: () => Record<string, unknown>[]; bots?: string[]; fetchStatuses?: number[] } = {}
) {
  let items = rawItems()
  const getItems = options.items ?? (() => items)
  const runner = fakeRunner(options.route ?? boardRoute(getItems, options.bots))
  const timers = new Map<number, Timer>()
  let nextTimer = 0
  let now = T0
  const posted: unknown[] = []
  const statuses = options.fetchStatuses ?? [200]
  const fetch: FetchLike = async (url, init) => {
    posted.push({ url, body: JSON.parse(init.body) })
    return { status: statuses[Math.min(posted.length - 1, statuses.length - 1)]!, text: async () => '' }
  }
  let id = 0
  const deps: Partial<BoardDeps> = {
    runner,
    fetch,
    sleep: async () => undefined,
    now: () => now,
    newId: () => `id${++id}`,
    setTimer: (fn, ms) => {
      timers.set(++nextTimer, { fn, ms })
      return nextTimer
    },
    clearTimer: (h) => void timers.delete(h as number)
  }
  main.setDepsForTesting(deps)
  return {
    runner,
    timers,
    posted,
    setItems: (next: Record<string, unknown>[]) => {
      items = next
    },
    advance: (ms: number) => {
      now += ms
    }
  }
}

let worker: TestWorker | undefined
afterEach(async () => {
  await worker?.deactivate()
  worker = undefined
  main.setDepsForTesting(null)
})

function statusUpdates(w: TestWorker) {
  return w.host.callsOf('statusBar.update') as { id: string; text: string; tone: string }[]
}

test('reads live items, counts them and drives the status bar', async () => {
  const h = harness()
  worker = await mountWorker(main)
  // Before the first read the status bar shows the placeholder.
  assert.equal(statusUpdates(worker)[0]?.text, 'Items: –')
  const snap = await worker.request('board.snapshot', {})
  assert.equal(snap.bot, BOT)
  assert.equal(snap.items.length, 6)
  assert.equal(snap.counts.open, 4)
  assert.equal(snap.counts.needs_you, 1)
  assert.equal(snap.error, null)
  assert.equal(snap.actionWebhookConfigured, false)
  assert.match(snap.setupCommand ?? '', /--bot 'Atlas'/)
  const last = statusUpdates(worker).at(-1)!
  assert.deepEqual([last.id, last.text, last.tone], [STATUS_ITEM_ID, 'Items: 1 needs you · 1 active', 'warning'])
  assert.ok(worker.posts.some((p) => p.event === 'board.updated'))
  // The first read is the baseline: no notification for what already needed you.
  assert.equal(worker.host.callsOf('notifications.show').length, 0)
  // The startup poll was scheduled.
  assert.ok([...h.timers.values()].some((t) => t.ms > 0))
  assert.deepEqual(worker.refusals, [])
})

test('notifies once when a new needs-you question appears', async () => {
  const h = harness()
  worker = await mountWorker(main)
  await worker.request('board.snapshot', {})
  h.setItems(rawItems({ 7: { status: 'needs_you', question: rawQuestion(), lastEventId: 'e90', version: 9 } }))
  await worker.request('board.refresh', {})
  const shown = worker.host.callsOf('notifications.show') as { title: string; body: string }[]
  assert.equal(shown.length, 1)
  assert.equal(shown[0]?.title, `${BOT}: #7 needs you`)
  assert.ok(shown[0]?.body.includes(DECISION_QUESTION))
  assert.equal(statusUpdates(worker).at(-1)?.text, 'Items: 2 needs you')
  // Same state again: nothing new.
  await worker.request('board.refresh', {})
  assert.equal(worker.host.callsOf('notifications.show').length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('respects notifyOnNeedsYou = false', async () => {
  const h = harness()
  worker = await mountWorker(main, { host: mockHost({ settings: { notifyOnNeedsYou: false } }) })
  await worker.request('board.snapshot', {})
  h.setItems(rawItems({ 7: { status: 'needs_you', question: rawQuestion() } }))
  await worker.request('board.refresh', {})
  assert.equal(worker.host.callsOf('notifications.show').length, 0)
})

test('survives CLI failures and recovers on the next refresh', async () => {
  let broken = true
  const good = boardRoute(() => rawItems())
  harness({
    route: (args) =>
      broken ? { stdout: '', stderr: '', exitCode: null, spawnError: 'Orca CLI not found at "orca"' } : good(args)
  })
  worker = await mountWorker(main)
  const failed = await worker.request('board.snapshot', {})
  assert.match(failed.error ?? '', /Orca CLI not found/)
  assert.equal(failed.fetchedAt, null)
  assert.equal(statusUpdates(worker).at(-1)?.tone, 'danger')
  assert.ok(worker.logs.some((l) => l.includes('refresh failed')))

  broken = false
  const ok = await worker.request('board.refresh', {})
  assert.equal(ok.error, null)
  assert.equal(ok.items.length, 6)

  // A later failure keeps the last good items and reports the error.
  broken = true
  const stale = await worker.request('board.refresh', {})
  assert.equal(stale.items.length, 6)
  assert.match(stale.error ?? '', /not found/)
  assert.deepEqual(worker.refusals, [])
})

test('stores the webhook encrypted and never echoes it', async () => {
  harness()
  const host = mockHost()
  worker = await mountWorker(main, { host })
  await worker.request('board.snapshot', {})
  const bad = await worker.request('board.webhook.save', { bot: BOT, url: 'ftp://nope' })
  assert.equal(bad.ok, false)
  const saved = await worker.request('board.webhook.save', { bot: BOT, url: FAKE_WEBHOOK })
  assert.equal(saved.ok, true)
  assert.equal(saved.snapshot.actionWebhookConfigured, true)
  assert.equal(saved.snapshot.actionWebhookPreview, 'https://hooks.example.test/…')
  assert.deepEqual(JSON.parse(String(host.data().secrets[WEBHOOK_SECRET_KEY])), { [BOT]: FAKE_WEBHOOK })
  const everything = JSON.stringify([
    saved,
    worker.posts,
    worker.logs,
    host.data().storage,
    await worker.request('board.snapshot', {})
  ])
  assert.ok(!everything.includes('abc123SECRETkey'))
  // Removing it turns actions off again.
  const removed = await worker.request('board.webhook.save', { bot: BOT, url: '' })
  assert.equal(removed.snapshot.actionWebhookConfigured, false)
  assert.equal(host.data().secrets[WEBHOOK_SECRET_KEY], undefined)
  assert.deepEqual(worker.refusals, [])
})

test('an action is sent, marked pending, probed and cleared when the item moves', async () => {
  const h = harness()
  worker = await mountWorker(main, {
    host: mockHost({ secrets: { [WEBHOOK_SECRET_KEY]: JSON.stringify({ [BOT]: FAKE_WEBHOOK }) } })
  })
  await worker.request('board.snapshot', {})
  const timersBefore = h.timers.size

  const result = await worker.request('board.action', {
    bot: BOT,
    action: 'answer_decision',
    itemNumber: 6,
    decisionQuestion: DECISION_QUESTION,
    selectedOption: 'Wait for the review'
  })
  assert.equal(result.ok, true)
  assert.equal(result.actionId, 'act_id1')
  const sent = h.posted[0] as { url: string; body: Record<string, unknown> }
  assert.equal(sent.url, FAKE_WEBHOOK)
  assert.equal(sent.body.action, 'answer_decision')
  assert.equal(sent.body.item_number, 6)
  assert.equal(sent.body.expected_version, 14)
  assert.equal(sent.body.selected_option, 'Wait for the review')
  assert.equal(sent.body.bot, BOT)
  // The worker re-read the item right before sending.
  assert.ok(h.runner.calls.some((c) => c.join(' ') === 'bot item show 6 --json'))

  assert.equal(result.snapshot.pending.length, 1)
  assert.deepEqual(
    [
      result.snapshot.pending[0]?.itemNumber,
      result.snapshot.pending[0]?.baseVersion,
      result.snapshot.pending[0]?.baseLastEventId
    ],
    [6, 14, 'e61']
  )
  // Probes at 2s, 5s, 10s, 20s plus the expiry check.
  const probeDelays = [...h.timers.values()].slice(timersBefore).map((t) => t.ms)
  assert.deepEqual(probeDelays, [2_000, 5_000, 10_000, 20_000, PENDING_TIMEOUT_MS + 1_000])

  // A second action on the same item waits for the first.
  const again = await worker.request('board.action', { bot: BOT, action: 'comment', itemNumber: 6, text: 'hi' })
  assert.equal(again.ok, false)
  assert.match(again.error ?? '', /already has an action waiting/)

  // Nothing moved yet: still pending.
  assert.equal((await worker.request('board.refresh', {})).pending.length, 1)

  // The bot moved the item: the badge clears with a notice.
  h.setItems(rawItems({ 6: { status: 'in_progress', question: null, version: 15, lastEventId: 'e70' } }))
  const after = await worker.request('board.refresh', {})
  assert.equal(after.pending.length, 0)
  assert.match(after.notices[0]?.text ?? '', /^#6 updated by the bot \(Answered “Wait for the review”\)\.$/)
  assert.deepEqual(worker.refusals, [])
})

test('pending actions also clear when only lastEventId moves, and expire after the timeout', async () => {
  const h = harness()
  worker = await mountWorker(main, {
    host: mockHost({ secrets: { [WEBHOOK_SECRET_KEY]: JSON.stringify({ [BOT]: FAKE_WEBHOOK }) } })
  })
  await worker.request('board.snapshot', {})
  assert.equal(
    (await worker.request('board.action', { bot: BOT, action: 'done', itemNumber: 7, note: 'shipped' })).ok,
    true
  )
  assert.equal(
    (await worker.request('board.action', { bot: BOT, action: 'cancel', itemNumber: 5, reason: 'not needed' })).ok,
    true
  )
  h.setItems(rawItems({ 7: { lastEventId: 'e999' } }))
  const snap = await worker.request('board.refresh', {})
  assert.deepEqual(
    snap.pending.map((p) => p.itemNumber),
    [5]
  )

  h.advance(PENDING_TIMEOUT_MS + 5_000)
  const expired = await worker.request('board.refresh', {})
  assert.equal(expired.pending.length, 0)
  assert.ok(expired.notices.some((n) => n.tone === 'warning' && n.text.startsWith('#5: no item update')))
})

test('refuses actions without a webhook, on stale state, and reports delivery failures', async () => {
  harness({ fetchStatuses: [404] })
  const host = mockHost()
  worker = await mountWorker(main, { host })
  await worker.request('board.snapshot', {})
  const noHook = await worker.request('board.action', { bot: BOT, action: 'done', itemNumber: 7 })
  assert.equal(noHook.ok, false)
  assert.match(noHook.error ?? '', /Set up the Action Webhook/)

  await worker.request('board.webhook.save', { bot: BOT, url: FAKE_WEBHOOK })
  const closed = await worker.request('board.action', { bot: BOT, action: 'done', itemNumber: 3 })
  assert.match(closed.error ?? '', /already closed/)
  const otherBot = await worker.request('board.action', { bot: OTHER_BOT, action: 'done', itemNumber: 7 })
  assert.match(otherBot.error ?? '', /showing Atlas/)
  const noReason = await worker.request('board.action', { bot: BOT, action: 'cancel', itemNumber: 7, reason: ' ' })
  assert.match(noReason.error ?? '', /needs a reason/)

  const rejected = await worker.request('board.action', { bot: BOT, action: 'done', itemNumber: 7 })
  assert.equal(rejected.ok, false)
  assert.match(rejected.error ?? '', /after 1 attempt\(s\): HTTP 404/)
  assert.equal(rejected.snapshot.pending.length, 0)
  assert.ok(!JSON.stringify([rejected, worker.logs]).includes('abc123SECRETkey'))
})

test('retries a transient webhook failure end to end', async () => {
  const h = harness({ fetchStatuses: [503, 200] })
  worker = await mountWorker(main, {
    host: mockHost({ secrets: { [WEBHOOK_SECRET_KEY]: JSON.stringify({ [BOT]: FAKE_WEBHOOK }) } })
  })
  await worker.request('board.snapshot', {})
  const result = await worker.request('board.action', {
    bot: BOT,
    action: 'comment',
    itemNumber: 7,
    text: 'Looks good'
  })
  assert.equal(result.ok, true)
  assert.equal(h.posted.length, 2)
  // Both attempts carry the same action id, so the bot can de-duplicate.
  const ids = h.posted.map((p) => (p as { body: { action_id: string } }).body.action_id)
  assert.equal(ids[0], ids[1])
})

test('switches bots, remembers the choice and honours defaultBot', async () => {
  const h = harness({ bots: [BOT, OTHER_BOT] })
  const host = mockHost({ settings: { defaultBot: OTHER_BOT } })
  worker = await mountWorker(main, { host })
  assert.equal((await worker.request('board.snapshot', {})).bot, OTHER_BOT)
  const switched = await worker.request('board.selectBot', { bot: BOT })
  assert.equal(switched.bot, BOT)
  assert.equal(host.data().storage.selectedBot, BOT)
  assert.ok(h.runner.calls.some((c) => c.includes('--bot') && c.includes(BOT)))
  await assert.rejects(worker.request('board.selectBot', { bot: ' ' }))
})

test('item detail comes from bot item show', async () => {
  harness()
  worker = await mountWorker(main)
  await worker.request('board.snapshot', {})
  const detail = await worker.request('board.detail', { number: 6 })
  assert.equal(detail.doneMeans, 'Migration applied in production with zero downtime')
  assert.equal(detail.events.length, 4)
  await assert.rejects(worker.request('board.detail', { number: 404 }))
  await assert.rejects(worker.request('board.detail', { number: -1 }))
})

test('palette commands refresh and summarise', async () => {
  harness()
  worker = await mountWorker(main)
  const refreshed = await worker.command(main.COMMANDS.refresh)
  assert.equal(refreshed, `${BOT}: 4 open (1 needs you, 1 in progress, 1 waiting, 1 planned) · 1 done · 1 canceled`)
  const opened = (await worker.command(main.COMMANDS.open)) as string
  assert.match(opened, /“Bot Items” tab in the right sidebar/)
  assert.deepEqual(worker.refusals, [])
})

test('a double press sends one action, and malformed actions are refused', async () => {
  const h = harness()
  worker = await mountWorker(main, {
    host: mockHost({ secrets: { [WEBHOOK_SECRET_KEY]: JSON.stringify({ [BOT]: FAKE_WEBHOOK }) } })
  })
  await worker.request('board.snapshot', {})
  const press = () => worker!.request('board.action', { bot: BOT, action: 'comment', itemNumber: 7, text: 'Hi' })
  const results = await Promise.all([press(), press()])
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true])
  assert.match(results.find((r) => !r.ok)?.error ?? '', /already has an action waiting/)
  assert.equal(h.posted.length, 1)

  const badNumber = await worker.request('board.action', {
    bot: BOT,
    action: 'comment',
    itemNumber: 'seven' as unknown as number,
    text: 'Hi'
  })
  assert.match(badNumber.error ?? '', /positive integer/)
  const badText = await worker.request('board.action', {
    bot: BOT,
    action: 'comment',
    itemNumber: 5,
    text: { evil: true } as unknown as string
  })
  assert.match(badText.error ?? '', /must be text/)
  assert.equal(h.posted.length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('a fresher row from item show updates counts; another bot’s item is refused', async () => {
  const h = harness()
  worker = await mountWorker(main)
  await worker.request('board.snapshot', {})
  h.setItems(rawItems().map((raw) => (raw.number === 7 ? { ...raw, status: 'done', version: 9 } : raw)))
  await worker.request('board.detail', { number: 7 })
  const snap = await worker.request('board.snapshot', {})
  assert.equal(snap.items.find((i) => i.number === 7)?.status, 'done')
  assert.equal(snap.counts.in_progress, 0)
  assert.equal(snap.counts.done, 2)
  assert.equal(snap.counts.open, 3)
  assert.equal(snap.counts.closed, 3)

  h.setItems(rawItems().map((raw) => (raw.number === 5 ? { ...raw, owner: { botId: 'bot-1', name: OTHER_BOT } } : raw)))
  await assert.rejects(worker.request('board.detail', { number: 5 }), (err: unknown) =>
    String((err as Error)?.message ?? err).includes(`belongs to ${OTHER_BOT}`)
  )
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('bot switch skips redundant bot list, serves per-bot cache immediately, and revalidates in background', async () => {
  const bots = [BOT, OTHER_BOT]
  const novaItems: Record<string, unknown>[] = [
    {
      ...rawItems()[0]!,
      number: 99,
      owner: { botId: 'bot-1', name: OTHER_BOT },
      title: 'Nova backlog item'
    }
  ]
  let atlasItems = rawItems()
  const calls: string[][] = []
  let pendingNova: ReturnType<typeof deferred<string>> | null = null
  let pendingAtlasReval: ReturnType<typeof deferred<string>> | null = null

  main.setDepsForTesting({
    runner: async (args) => {
      calls.push([...args])
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bots: bots.map((name, i) => ({ id: `bot-${i}`, name, agent: 'claude', paused: false })) }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botName = args[args.indexOf('--bot') + 1]
        if (botName === OTHER_BOT && pendingNova) {
          const out = await pendingNova.promise
          return { stdout: out, stderr: '', exitCode: 0 }
        }
        if (botName === BOT && pendingAtlasReval) {
          const out = await pendingAtlasReval.promise
          return { stdout: out, stderr: '', exitCode: 0 }
        }
        const rows = botName === OTHER_BOT ? novaItems : atlasItems
        const counts: Record<string, number> = {}
        for (const row of rows) counts[String(row.status)] = (counts[String(row.status)] ?? 0) + 1
        return {
          stdout: JSON.stringify({ ok: true, result: { botName, items: rows, counts } }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 2 }
    },
    fetch: async () => ({ status: 200, text: async () => '' }),
    sleep: async () => undefined,
    now: () => T0,
    newId: () => 'id1',
    setTimer: () => 1,
    clearTimer: () => undefined
  })

  worker = await mountWorker(main)
  const initial = await worker.request('board.snapshot', {})
  assert.equal(initial.bot, BOT)
  assert.equal(initial.items.length, 6)

  // First (cold) switch to OTHER_BOT: returns immediately with bot=OTHER_BOT and skips `bot list`.
  calls.length = 0
  pendingNova = deferred<string>()
  const coldSwitch = await worker.request('board.selectBot', { bot: OTHER_BOT })
  assert.equal(coldSwitch.bot, OTHER_BOT)
  assert.equal(coldSwitch.loading, true)
  assert.equal(coldSwitch.fetchedAt, null)
  assert.equal(calls.some((c) => c[0] === 'bot' && c[1] === 'list'), false)
  assert.equal(calls.some((c) => c[0] === 'bot' && c[1] === 'item' && c[2] === 'list' && c.includes(OTHER_BOT)), true)

  // Complete Nova's background fetch.
  pendingNova.resolve(
    JSON.stringify({ ok: true, result: { botName: OTHER_BOT, items: novaItems, counts: { in_progress: 1 } } })
  )
  await main.currentBoard()!.getSnapshot()
  const afterNova = await worker.request('board.snapshot', {})
  assert.equal(afterNova.bot, OTHER_BOT)
  assert.equal(afterNova.items[0]?.title, 'Nova backlog item')

  // Warm switch back to BOT: returns Atlas's cached items immediately while revalidating in background!
  calls.length = 0
  pendingNova = null
  pendingAtlasReval = deferred<string>()
  atlasItems = rawItems({ 7: { title: 'Updated billing export' } })
  const warmSwitch = await worker.request('board.selectBot', { bot: BOT })
  assert.equal(warmSwitch.bot, BOT)
  assert.equal(warmSwitch.loading, false)
  assert.equal(warmSwitch.items.length, 6)
  assert.equal(warmSwitch.items.find((i) => i.number === 7)?.title, 'Build the billing export')
  assert.equal(calls.some((c) => c[0] === 'bot' && c[1] === 'list'), false)

  // Background revalidation completes and updates the board seamlessly.
  const updatedCounts: Record<string, number> = {}
  for (const row of atlasItems) updatedCounts[String(row.status)] = (updatedCounts[String(row.status)] ?? 0) + 1
  pendingAtlasReval.resolve(
    JSON.stringify({ ok: true, result: { botName: BOT, items: atlasItems, counts: updatedCounts } })
  )
  await main.currentBoard()!.getSnapshot()
  const refreshedAtlas = await worker.request('board.snapshot', {})
  assert.equal(refreshedAtlas.items.find((i) => i.number === 7)?.title, 'Updated billing export')
})

test('rapid bot switching aborts superseded CLI fetches and blocks stale out-of-order updates', async () => {
  const thirdBot = 'Zephyr'
  const bots = [BOT, OTHER_BOT, thirdBot]
  const signals = new Map<string, AbortSignal | undefined>()
  const gates = new Map<string, ReturnType<typeof deferred<string>>>()

  main.setDepsForTesting({
    runner: async (args, options) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bots: bots.map((name, i) => ({ id: `bot-${i}`, name, agent: 'claude', paused: false })) }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botName = args[args.indexOf('--bot') + 1]!
        const gate = gates.get(botName)
        if (gate) {
          signals.set(botName, options?.signal)
          const stdout = await gate.promise
          return { stdout, stderr: '', exitCode: 0 }
        }
        const rows = [
          { ...rawItems()[0]!, number: 1, owner: { botId: 'bot-0', name: botName }, title: `${botName} item` }
        ]
        return {
          stdout: JSON.stringify({ ok: true, result: { botName, items: rows, counts: { in_progress: 1 } } }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 2 }
    },
    fetch: async () => ({ status: 200, text: async () => '' }),
    sleep: async () => undefined,
    now: () => T0,
    newId: () => 'id1',
    setTimer: () => 1,
    clearTimer: () => undefined
  })

  worker = await mountWorker(main)
  await worker.request('board.snapshot', {})

  // Gate both OTHER_BOT and thirdBot so we can force out-of-order resolution.
  const novaGate = deferred<string>()
  const zephyrGate = deferred<string>()
  gates.set(OTHER_BOT, novaGate)
  gates.set(thirdBot, zephyrGate)

  await worker.request('board.selectBot', { bot: OTHER_BOT })
  const postsBeforeZephyr = worker.posts.length
  await worker.request('board.selectBot', { bot: thirdBot })

  // Switching to Zephyr immediately aborted Nova's in-flight CLI request.
  assert.equal(signals.get(OTHER_BOT)?.aborted, true)
  assert.equal(signals.get(thirdBot)?.aborted, false)

  // Resolve Zephyr first, then resolve stale Nova afterwards.
  const makeResp = (name: string, title: string) =>
    JSON.stringify({
      ok: true,
      result: {
        botName: name,
        items: [{ ...rawItems()[0]!, number: 10, owner: { botId: 'b', name }, title }],
        counts: { in_progress: 1 }
      }
    })
  zephyrGate.resolve(makeResp(thirdBot, 'Zephyr final item'))
  await main.currentBoard()!.getSnapshot()
  novaGate.resolve(makeResp(OTHER_BOT, 'Stale Nova item'))
  await new Promise((r) => setTimeout(r, 0))

  const finalSnap = await worker.request('board.snapshot', {})
  assert.equal(finalSnap.bot, thirdBot)
  assert.equal(finalSnap.items[0]?.title, 'Zephyr final item')
  const postsAfterZephyr = worker.posts.slice(postsBeforeZephyr)
  assert.equal(
    postsAfterZephyr.some((p) => (p.payload as { bot?: string })?.bot === OTHER_BOT),
    false
  )
})

test('background poll refreshes quietly without flashing loading: true', async () => {
  const timers = new Map<number, () => void>()
  let nextId = 0
  let gate: ReturnType<typeof deferred<string>> | null = null

  main.setDepsForTesting({
    runner: async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: 'bot-0', name: BOT, agent: 'claude', paused: false }] } }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (gate) return { stdout: await gate.promise, stderr: '', exitCode: 0 }
        const rows = rawItems()
        return {
          stdout: JSON.stringify({ ok: true, result: { botName: BOT, items: rows, counts: { in_progress: 1 } } }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 2 }
    },
    fetch: async () => ({ status: 200, text: async () => '' }),
    sleep: async () => undefined,
    now: () => T0,
    newId: () => 'id1',
    setTimer: (fn) => {
      const id = ++nextId
      timers.set(id, fn)
      return id
    },
    clearTimer: (h) => void timers.delete(h as number)
  })

  worker = await mountWorker(main)
  await worker.request('board.snapshot', {})
  const beforePosts = worker.posts.length
  gate = deferred<string>()
  // Fire the scheduled poll timer.
  const [pollFn] = [...timers.values()]
  pollFn!()
  await new Promise((r) => setTimeout(r, 0))
  // While the quiet poll is in flight, no `loading: true` snapshot is posted.
  const midPosts = worker.posts.slice(beforePosts)
  assert.equal(
    midPosts.some((p) => (p.payload as { loading?: boolean })?.loading === true),
    false
  )
  gate.resolve(JSON.stringify({ ok: true, result: { botName: BOT, items: rawItems(), counts: { in_progress: 1 } } }))
  await main.currentBoard()!.getSnapshot()
})

test('background pre-warm populates botCache and botSummaries for <=4 bots without loading flicker', async () => {
  const bots = [BOT, OTHER_BOT]
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let nextTimer = 0
  let novaRevalGate: ReturnType<typeof deferred<string>> | null = null
  const novaRows: Record<string, unknown>[] = [
    { ...rawItems()[1]!, number: 42, owner: { botId: 'bot-1', name: OTHER_BOT }, title: 'Nova urgent decision' }
  ]

  main.setDepsForTesting({
    runner: async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bots: bots.map((name, i) => ({ id: `bot-${i}`, name, agent: 'claude', paused: false })) }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botName = args[args.indexOf('--bot') + 1]
        if (botName === OTHER_BOT) {
          if (novaRevalGate) return { stdout: await novaRevalGate.promise, stderr: '', exitCode: 0 }
          return {
            stdout: JSON.stringify({ ok: true, result: { botName, items: novaRows, counts: { needs_you: 1 } } }),
            stderr: '',
            exitCode: 0
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { botName, items: rawItems(), counts: { needs_you: 1, in_progress: 1, waiting: 1, planned: 1, done: 1, canceled: 1 } }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return { stdout: '', stderr: 'unexpected', exitCode: 2 }
    },
    fetch: async () => ({ status: 200, text: async () => '' }),
    sleep: async () => undefined,
    now: () => T0,
    newId: () => 'id1',
    setTimer: (fn, ms) => {
      const id = ++nextTimer
      timers.set(id, { fn, ms })
      return id
    },
    clearTimer: (h) => void timers.delete(h as number)
  })

  worker = await mountWorker(main)
  const snap = await worker.request('board.snapshot', {})
  assert.deepEqual(snap.botSummaries?.[BOT], { open: 4, needs_you: 1, in_progress: 1 })
  assert.equal(snap.botSummaries?.[OTHER_BOT], undefined)

  // Pre-warm timer was scheduled for the sibling bot.
  const prewarm = [...timers.values()].find((t) => t.ms === PREWARM_DELAY_MS)
  assert.ok(prewarm)
  const postsBefore = worker.posts.length
  prewarm.fn()
  await new Promise((r) => setTimeout(r, 10))

  // Pre-warm published updated botSummaries without ever flashing loading: true.
  const prewarmPosts = worker.posts.slice(postsBefore)
  assert.equal(prewarmPosts.some((p) => (p.payload as { loading?: boolean })?.loading === true), false)
  const afterPrewarm = await worker.request('board.snapshot', {})
  assert.deepEqual(afterPrewarm.botSummaries?.[OTHER_BOT], { open: 1, needs_you: 1, in_progress: 0 })

  // Very first switch to OTHER_BOT is now an instant warm cache hit (loading: false, items present)!
  novaRevalGate = deferred<string>()
  const firstSwitch = await worker.request('board.selectBot', { bot: OTHER_BOT })
  assert.equal(firstSwitch.bot, OTHER_BOT)
  assert.equal(firstSwitch.loading, false)
  assert.equal(firstSwitch.fetchedAt, T0)
  assert.equal(firstSwitch.items[0]?.title, 'Nova urgent decision')

  novaRevalGate.resolve(
    JSON.stringify({ ok: true, result: { botName: OTHER_BOT, items: novaRows, counts: { needs_you: 1 } } })
  )
  await main.currentBoard()!.getSnapshot()
})

test('background pre-warm is skipped when there are 5 or more bots', async () => {
  const fiveBots = [BOT, OTHER_BOT, 'Zephyr', 'Echo', 'Orion']
  const h = harness({ bots: fiveBots })
  worker = await mountWorker(main)
  await worker.request('board.snapshot', {})
  assert.equal([...h.timers.values()].some((t) => t.ms === PREWARM_DELAY_MS), false)
})
