import { assert, test } from 'orca/testing'
import { sampleItems } from './fixtures'
import { filterCount, filterItems, matchesSearch, setupCommand, shellQuote, statusBarView } from './items'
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
  assert.equal(active.tone, 'accent')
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
