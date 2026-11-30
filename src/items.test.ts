import { assert, test } from 'orca/testing'
import { liveBoardSnapshot, sampleItems, T0 } from './fixtures'
import {
  activityFreshness,
  BOT_AVATAR_ICONS,
  BOT_STRIP_MAX,
  botAvatarIcon,
  botAvatarIcons,
  botPillLabel,
  botPillTooltip,
  cardBorder,
  filterCount,
  filterItems,
  KPI_LANES,
  laneStyle,
  matchesSearch,
  setupCommand,
  shellQuote,
  statusBarView,
  statusChip,
  workerChip,
  workerTone
} from './items'
import { emptyCounts } from './types'

const numbers = (items: { number: number }[]) => items.map((i) => i.number)

test('Open is the unclosed set, urgent first', () => {
  const items = sampleItems()
  assert.deepEqual(numbers(filterItems(items, 'open', '')), [6, 7, 5, 4])
  assert.deepEqual(numbers(filterItems(items, 'needs_you', '')), [6])
  // Closed items: newest activity first (#2 moved last in the fixture).
  assert.deepEqual(numbers(filterItems(items, 'closed', '')), [2, 3])
  assert.equal(filterItems(items, 'all', '').length, 6)
  assert.deepEqual(
    (['open', 'needs_you', 'all', 'closed'] as const).map((f) => filterCount(items, f)),
    [4, 1, 6, 2]
  )
})

test('search by #number, bare number and keywords', () => {
  const items = sampleItems()
  assert.deepEqual(numbers(filterItems(items, 'all', '#6')), [6])
  assert.deepEqual(numbers(filterItems(items, 'all', '3')), [3])
  assert.deepEqual(numbers(filterItems(items, 'all', '#99')), [])
  assert.deepEqual(numbers(filterItems(items, 'all', 'MIGRATION')), [6])
  // Every word must match, across title and decision question.
  assert.deepEqual(numbers(filterItems(items, 'all', 'migration review')), [6])
  assert.deepEqual(numbers(filterItems(items, 'all', 'csv export')), [7])
  assert.deepEqual(numbers(filterItems(items, 'open', 'login')), [])
  assert.equal(matchesSearch(items[0]!, '   '), true)
})

test('status bar tone follows what needs attention', () => {
  const counts = { ...emptyCounts(), needs_you: 1, in_progress: 1, done: 3, open: 2, closed: 3 }
  const busy = statusBarView({ bot: 'Atlas', counts, error: null, pending: 0 })
  assert.equal(busy.text, 'Items: 1 needs you · 1 active')
  assert.equal(busy.tone, 'warning')
  assert.equal(busy.icon, 'bell')

  const active = statusBarView({ bot: 'Atlas', counts: { ...counts, needs_you: 0, open: 1 }, error: null, pending: 1 })
  assert.equal(active.text, 'Items: 1 active')
  assert.equal(active.tone, 'success')
  assert.equal(active.icon, 'layers')
  assert.match(active.tooltip, /1 action\(s\) waiting/)

  const waiting = statusBarView({
    bot: 'Atlas',
    counts: { ...emptyCounts(), waiting: 2, open: 2 },
    error: null,
    pending: 0
  })
  assert.equal(waiting.text, 'Items: 2 open')
  assert.equal(waiting.tone, 'neutral')

  const clear = statusBarView({ bot: 'Atlas', counts: emptyCounts(), error: null, pending: 0 })
  assert.equal(clear.text, 'Items: all clear')
  assert.equal(clear.tone, 'success')
  assert.equal(clear.icon, 'check')

  const down = statusBarView({ bot: null, counts: null, error: 'Orca CLI not found', pending: 0 })
  assert.equal(down.tone, 'danger')
  assert.equal(down.icon, 'warning')
  assert.equal(statusBarView({ bot: null, counts: null, error: null, pending: 0 }).icon, 'layers')
  assert.match(down.tooltip, /Orca CLI not found/)
})

test('setup command quotes the bot and filters on the payload source', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`)
  const cmd = setupCommand("Bob's Bot")
  assert.match(cmd, /^orca automations create/)
  assert.ok(cmd.includes(`--bot 'Bob'\\''s Bot'`))
  assert.ok(cmd.includes(`--name 'Bot Items Board Actions'`))
  assert.ok(cmd.includes('webhook.call where="body.source = orca-bot-items-board" subject-from=body.action_id'))
  assert.ok(
    cmd.includes(
      'pick=body.action_id,body.action,body.item_number,body.item_uid,body.expected_version,body.decision_question'
    )
  )
  assert.ok(cmd.includes('--runs-in chat'))
  assert.ok(!/https?:\/\//.test(cmd))
})

test('no status or worker pill is a solid accent (stark white in the dark theme)', () => {
  const statuses = ['needs_you', 'in_progress', 'waiting', 'planned', 'done', 'canceled'] as const
  const specs = [
    ...statuses.map(statusChip),
    ...['working', 'running', 'completed', 'failed', 'blocked', 'idle'].map((s) => workerChip(s, 1))
  ]
  for (const spec of specs) assert.notEqual(spec.tone, 'accent')
  assert.deepEqual(statusChip('needs_you'), { kind: 'badge', tone: 'warning', text: 'Needs you' })
  // In progress is a calm neutral hairline pill with ◐, never green beside the green "N working".
  assert.deepEqual(statusChip('in_progress'), { kind: 'pill', tone: 'neutral', glyph: '◐', text: 'In progress' })
  assert.notEqual(statusChip('in_progress').tone, workerChip('working', 1).tone)
  // Waiting and planned recede (muted) with their own glyphs; no status is a filled grey Badge,
  // so none reads like the chat Badge ("Home").
  assert.deepEqual(statusChip('waiting'), { kind: 'pill', tone: 'muted', glyph: '◷', text: 'Waiting' })
  assert.deepEqual(statusChip('planned'), { kind: 'pill', tone: 'muted', glyph: '○', text: 'Planned' })
  for (const s of statuses) {
    const spec = statusChip(s)
    if (spec.kind === 'badge') assert.equal(s, 'needs_you')
    else assert.notEqual(spec.live, true)
  }
  // Amber is reserved for needs you: no item status or live worker pill uses warning.
  for (const s of statuses.filter((x) => x !== 'needs_you')) assert.notEqual(statusChip(s).tone, 'warning')
  assert.notEqual(workerChip('working', 1).tone, 'warning')
  const glyphs = statuses.map(statusChip).flatMap((c) => (c.kind === 'pill' ? [c.glyph] : []))
  assert.equal(new Set(glyphs).size, glyphs.length)
  assert.deepEqual(statusChip('done'), { kind: 'pill', tone: 'success', glyph: '✓', text: 'Done' })
  assert.equal(statusChip('canceled').tone, 'muted')
})

test('worker activity reads unlike item status: live, finished, failed, idle', () => {
  const live = workerChip('working', 1)
  assert.equal(live.kind, 'pill')
  assert.equal(live.kind === 'pill' && live.live, true)
  assert.equal(live.text, '1 working')
  assert.equal(workerChip('running').tone, 'success')
  assert.deepEqual(workerChip('failed', 2), { kind: 'badge', tone: 'danger', text: '2 failed' })
  assert.deepEqual(workerChip('completed'), { kind: 'pill', tone: 'success', glyph: '✓', text: 'completed' })
  assert.equal(workerChip('blocked').tone, 'warning')
  assert.equal(workerChip('idle').tone, 'muted')
  assert.equal(workerTone('working'), 'success')
  assert.equal(workerTone('error'), 'danger')
})

test('KPI lanes light up in their own colour only when they hold work', () => {
  const tones = KPI_LANES.map((l) => l.tone)
  assert.deepEqual(KPI_LANES.map((l) => l.key), ['needs_you', 'in_progress', 'waiting', 'planned'])
  assert.equal(new Set(KPI_LANES.map((l) => l.glyph)).size, 4)
  assert.deepEqual(tones, ['warning', 'success', 'accent', 'neutral'])
  for (const lane of KPI_LANES) {
    const zero = laneStyle(lane.tone, 0)
    assert.equal(zero.active, false)
    assert.equal(zero.countTone, 'muted')
    assert.equal(zero.border, true)
    assert.equal(zero.background, 'none')
    const on = laneStyle(lane.tone, 3)
    assert.equal(on.active, true)
    assert.notEqual(on.countTone, 'muted')
    assert.notEqual(on.background, 'none')
  }
  assert.deepEqual(laneStyle('warning', 1), {
    active: true,
    border: 'warning',
    background: 'warning',
    countTone: 'warning',
    glyphTone: 'warning'
  })
  assert.equal(laneStyle('success', 3).countTone, 'success')
  // An empty coloured lane keeps its small coloured glyph.
  assert.equal(laneStyle('success', 0).glyphTone, 'success')
})

test('card hairline and activity freshness follow live work', () => {
  const byNumber = new Map(liveBoardSnapshot().items.map((i) => [i.number, i]))
  const item = (n: number) => byNumber.get(n)!
  assert.equal(cardBorder(item(17)), 'warning')
  assert.equal(cardBorder(item(19)), 'success')
  assert.equal(cardBorder(item(13)), true)
  assert.equal(cardBorder(item(16)), true)
  assert.equal(cardBorder(item(12)), true)
  assert.equal(activityFreshness(item(19), T0), 'live')
  assert.equal(activityFreshness(item(17), T0), 'recent')
  assert.equal(activityFreshness(item(13), T0), 'stale')
})

test('bot pill labels and tooltips format cached counts, paused bots and uncached bots', () => {
  assert.equal(BOT_STRIP_MAX, 4)
  const bot = { name: 'Atlas', agent: 'claude', paused: false }
  const paused = { name: 'OldBot', agent: 'codex', paused: true }
  assert.equal(botPillLabel(bot, undefined), 'Atlas')
  assert.equal(botPillLabel(bot, { open: 4, needs_you: 1, in_progress: 2 }), 'Atlas · ● 1')
  assert.equal(botPillLabel(bot, { open: 3, needs_you: 0, in_progress: 1 }), 'Atlas · 3')
  assert.equal(botPillLabel(bot, { open: 0, needs_you: 0, in_progress: 0 }), 'Atlas')
  assert.equal(botPillLabel(paused, { open: 2, needs_you: 1, in_progress: 0 }), 'OldBot (paused)')

  assert.equal(
    botPillTooltip(bot, { open: 4, needs_you: 1, in_progress: 2 }, false),
    'Atlas · claude · 1 needs you, 2 active'
  )
  assert.equal(botPillTooltip(bot, { open: 0, needs_you: 0, in_progress: 0 }, true), 'Atlas · claude · all clear')
  assert.equal(botPillTooltip(bot, undefined, false), 'Atlas · claude · click to switch')
  assert.equal(botPillTooltip(paused, undefined, false), 'OldBot · codex · paused · click to switch')
})

test('botAvatarIcons assigns deterministic, collision-free non-status icons even on the same agent', () => {
  assert.equal(botAvatarIcon('Rotta'), botAvatarIcon('rotta'))
  const sameAgentBots = [
    { name: 'Rotta', agent: 'antigravity', paused: false },
    { name: 'ayuta', agent: 'antigravity', paused: false },
    { name: 'Atlas', agent: 'antigravity', paused: false },
    { name: 'Nova', agent: 'antigravity', paused: false }
  ]
  const map = botAvatarIcons(sameAgentBots)
  const chosen = sameAgentBots.map((b) => map.get(b.name)!)
  assert.equal(new Set(chosen).size, sameAgentBots.length)
  for (const icon of chosen) {
    assert.ok(BOT_AVATAR_ICONS.includes(icon))
    assert.ok(!['bot', 'bell', 'pause', 'warning', 'error', 'check'].includes(icon))
  }
})
