// Mounts the real panel with a stand-in worker (mockHost `requests`) and drives it the way a
// person would: tabs, search, expanding an item, quick replies and the action forms.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { BOT, DECISION_QUESTION, OTHER_BOT, sampleDetail, sampleSnapshot, T0 } from './fixtures'
import * as panel from './panel'
import type { ActionRequest, ActionResult, Snapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

function fakeWorker(initial: Snapshot = sampleSnapshot(), options: { actionOk?: boolean } = {}) {
  let snap = initial
  const actions: ActionRequest[] = []
  const saves: { bot: string; url: string }[] = []
  const selects: string[] = []
  let refreshes = 0
  const host = mockHost({
    requests: {
      'board.snapshot': () => snap,
      'board.refresh': () => {
        refreshes += 1
        return snap
      },
      'board.selectBot': ({ bot }) => {
        selects.push(bot)
        snap = { ...snap, bot }
        return snap
      },
      'board.detail': ({ number }) => sampleDetail(number),
      'board.action': (input): ActionResult => {
        actions.push(input)
        if (options.actionOk === false) return { ok: false, actionId: null, error: 'HTTP 404', snapshot: snap }
        snap = {
          ...snap,
          pending: [
            {
              actionId: `act_${actions.length}`,
              bot: input.bot,
              itemNumber: input.itemNumber,
              action: input.action,
              summary: 'Sent',
              sentAt: T0,
              baseVersion: 1,
              baseLastEventId: null
            }
          ]
        }
        return { ok: true, actionId: `act_${actions.length}`, error: null, snapshot: snap }
      },
      'board.webhook.save': ({ bot, url }) => {
        saves.push({ bot, url })
        snap = {
          ...snap,
          actionWebhookConfigured: url !== '',
          actionWebhookPreview: url ? 'https://hooks.example.test/…' : null
        }
        return { ok: true, error: null, snapshot: snap }
      }
    }
  })
  return {
    host,
    actions,
    saves,
    selects,
    refreshes: () => refreshes,
    current: () => snap,
    replace: (next: Snapshot) => {
      snap = next
    }
  }
}

function clean(v: TestPanel) {
  assert.deepEqual(v.errors, [])
  assert.deepEqual(v.warnings, [])
  assert.deepEqual(v.refusals, [])
}

const button = (text: string | RegExp) => ({ role: 'button', text })

test('shows unclosed items by default with KPIs and a needs-you alert', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  assert.ok(view.find({ text: '4 unclosed' }))
  assert.ok(view.find({ text: '1 done · 1 canceled' }))
  assert.equal(view.valueOf({ label: 'Item filter' }), 'open')
  assert.ok(view.find({ text: '#6 Database migration rollout' }))
  assert.ok(view.find({ text: `Needs you: ${DECISION_QUESTION}` }))
  assert.ok(view.find({ text: '1 working' }))
  assert.ok(view.find({ text: '1 failed' }))
  assert.equal(view.find({ text: '#3 Fix login redirect loop' }), null)
  assert.deepEqual(
    view.findAll({ role: 'tab' }).map((t) => t.label),
    ['Open 4', 'Needs you 1', 'All 6', 'Closed 2']
  )
  clean(view)
})

test('filters by tab and searches by #number or keyword', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.select({ label: 'Item filter' }, 'closed')
  assert.ok(view.find({ text: '#3 Fix login redirect loop' }))
  assert.ok(view.find({ text: 'Superseded by the new design system.' }))
  assert.equal(view.find({ text: '#6 Database migration rollout' }), null)

  await view.select({ label: 'Item filter' }, 'all')
  await view.type({ label: 'Search items' }, '#7')
  assert.ok(view.find({ text: '#7 Build the billing export' }))
  assert.equal(view.findAll({ role: 'button', text: /^Open #/ }).length, 1)

  await view.type({ label: 'Search items' }, 'nothing-matches-this', { replace: true })
  assert.ok(view.find({ type: 'EmptyState', label: 'No matching items' }))

  await view.select({ label: 'Item filter' }, 'needs_you')
  await view.type({ label: 'Search items' }, '', { replace: true })
  assert.ok(view.find({ text: '#6 Database migration rollout' }))
  assert.equal(view.findAll({ role: 'button', text: /^Open #/ }).length, 1)
  clean(view)
})

test('expands an item and answers a decision with one press', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(button('Open #6'))
  assert.ok(view.find({ text: 'Migration applied in production with zero downtime' }))
  assert.ok(view.find({ type: 'Markdown' }))
  assert.ok(view.find({ text: 'Please double-check the rollback plan.' }))
  assert.ok(view.find({ text: 'Dry run on staging' }))
  const recommended = view.find(button('Wait for the review (recommended)'))
  assert.equal(recommended?.props.variant, 'solid')
  assert.ok(view.find({ text: 'Safer; ships Monday' }))

  await view.press(button('Wait for the review (recommended)'))
  assert.deepEqual(w.actions, [
    {
      bot: BOT,
      action: 'answer_decision',
      itemNumber: 6,
      decisionQuestion: DECISION_QUESTION,
      selectedOption: 'Wait for the review'
    }
  ])
  assert.ok(view.find({ text: 'Pending bot update…' }))
  assert.ok(view.find({ text: 'Sent to the bot. Waiting for it to update the item…' }))
  assert.equal(view.find(button('Ship tonight'))?.disabled, true)
  assert.equal(view.find(button('Mark done'))?.disabled, true)

  // The worker reports the item moved: the badge goes and actions unlock.
  await view.post('board.updated', { ...w.current(), pending: [] })
  assert.equal(view.find({ text: 'Pending bot update…' }), null)
  assert.equal(view.find(button('Mark done'))?.disabled, false)
  clean(view)
})

test('sends a custom reply', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(button('Open #6'))
  assert.equal(view.find(button('Send reply 1'))?.disabled, true)
  await view.type({ label: 'Your own reply to question 1' }, 'Ship Monday morning instead')
  await view.press(button('Send reply 1'))
  assert.deepEqual(w.actions[0], {
    bot: BOT,
    action: 'answer_decision',
    itemNumber: 6,
    decisionQuestion: DECISION_QUESTION,
    replyText: 'Ship Monday morning instead'
  })
  clean(view)
})

test('Mark done sends the optional note', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(button('Open #7'))
  await view.press(button('Mark done'))
  await view.type({ label: 'Done note (optional)' }, 'Exported and verified')
  await view.press(button('Confirm done'))
  assert.deepEqual(w.actions, [{ bot: BOT, action: 'done', itemNumber: 7, note: 'Exported and verified' }])
  clean(view)
})

test('Cancel asks for a reason before it can be confirmed', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(button('Open #7'))
  await view.press(button('Cancel item'))
  assert.ok(
    view.find({ type: 'Callout', label: 'Cancel #7?' }) ?? view.find({ text: /This closes the item as canceled/ })
  )
  assert.equal(view.find(button('Confirm cancel'))?.disabled, true)
  await view.press(button('Keep item'))
  assert.equal(view.find(button('Confirm cancel')), null)
  assert.equal(w.actions.length, 0)

  await view.press(button('Cancel item'))
  await view.type({ label: 'Reason (required)' }, 'Customer dropped the request')
  assert.equal(view.find(button('Confirm cancel'))?.disabled, false)
  await view.press(button('Confirm cancel'))
  assert.deepEqual(w.actions, [{ bot: BOT, action: 'cancel', itemNumber: 7, reason: 'Customer dropped the request' }])
  clean(view)
})

test('Comment sends text and a failed send shows the error', async () => {
  const w = fakeWorker(sampleSnapshot(), { actionOk: false })
  view = await mount(panel, { host: w.host })
  await view.press(button('Open #7'))
  await view.press(button('Comment'))
  assert.equal(view.find(button('Send comment'))?.disabled, true)
  await view.type({ label: 'Comment' }, 'Please add a totals row')
  await view.press(button('Send comment'))
  assert.deepEqual(w.actions, [{ bot: BOT, action: 'comment', itemNumber: 7, text: 'Please add a totals row' }])
  assert.ok(view.find({ text: 'HTTP 404' }))
  // The draft survives a failed send.
  assert.equal(view.valueOf({ label: 'Comment' }), 'Please add a totals row')
  clean(view)
})

test('closed items offer Reopen instead of Done and Cancel', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host, persisted: { plugin: { filter: 'closed' } } })
  await view.press(button('Open #3'))
  assert.equal(view.find(button('Mark done')), null)
  assert.equal(view.find(button('Cancel item')), null)
  await view.press(button('Reopen'))
  await view.type({ label: 'Why reopen? (optional)' }, 'The redirect is back')
  await view.press(button('Confirm reopen'))
  assert.deepEqual(w.actions, [{ bot: BOT, action: 'reopen', itemNumber: 3, note: 'The redirect is back' }])
  clean(view)
})

test('without a webhook the setup guide shows and saving one turns actions on', async () => {
  const w = fakeWorker(sampleSnapshot({ actionWebhookConfigured: false, actionWebhookPreview: null }))
  view = await mount(panel, { host: w.host })
  assert.equal(view.valueOf({ label: 'Action Webhook' }), true)
  const code = view.find({ type: 'CodeView' })
  assert.match(String(code?.props.code), /orca automations create/)
  assert.match(String(code?.props.code), /--bot 'Atlas'/)
  await view.press(button('Open #7'))
  assert.equal(view.find(button('Mark done'))?.disabled, true)
  assert.ok(view.find({ text: /Actions are off until the Action Webhook is set up/ }))

  const field = view.find({ label: 'Action webhook URL' })
  assert.equal(field?.props.type, 'password')
  await view.type({ label: 'Action webhook URL' }, 'https://hooks.example.test/webhook/xyz')
  await view.press(button('Save webhook'))
  assert.deepEqual(w.saves, [{ bot: BOT, url: 'https://hooks.example.test/webhook/xyz' }])
  // The section folds away and shows only the masked origin.
  assert.equal(view.valueOf({ label: 'Action Webhook' }), false)
  assert.equal(view.find({ label: 'Action Webhook' })?.props.description, 'On · https://hooks.example.test/…')
  assert.equal(view.find(button('Mark done'))?.disabled, false)
  assert.ok(view.find({ text: `Action Webhook saved for ${BOT}. Actions are on.` }))
  // The panel never shows the URL itself.
  assert.ok(!JSON.stringify(view.tree()).includes('webhook/xyz'))
  clean(view)
})

test('error banner offers Retry and keeps the last data', async () => {
  const w = fakeWorker(sampleSnapshot({ error: 'orca bot item list: timed out after 20s' }))
  view = await mount(panel, { host: w.host })
  assert.ok(view.summary().some((line) => line.includes('Refresh failed')))
  assert.ok(view.find({ text: 'orca bot item list: timed out after 20s' }))
  assert.ok(view.find({ text: '#6 Database migration rollout' }))
  await view.press(button('Retry'))
  assert.equal(w.refreshes(), 1)
  clean(view)
})

test('a worker that cannot answer shows a retryable error', async () => {
  const host = mockHost({
    requests: {
      'board.snapshot': () => {
        throw new Error('worker unavailable')
      },
      'board.refresh': () => sampleSnapshot()
    }
  })
  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'worker unavailable' }))
  await view.press(button('Retry'))
  assert.ok(view.find({ text: '4 unclosed' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('the bot switcher asks the worker to switch', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.select({ label: 'Bot' }, OTHER_BOT)
  assert.deepEqual(w.selects, [OTHER_BOT])
  assert.equal(view.valueOf({ label: 'Bot' }), OTHER_BOT)
  clean(view)
})

test('a bot switch pushed by the worker drops the old bot’s open item and drafts', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(button('Open #7'))
  await view.press(button('Comment'))
  await view.type({ label: 'Comment' }, 'meant for the first bot')
  await view.post('board.updated', { ...w.current(), bot: OTHER_BOT })
  assert.equal(view.find({ label: 'Comment' }), null)
  assert.ok(view.find(button('Open #7')))
  // Coming back does not resurrect the old draft.
  await view.post('board.updated', { ...w.current(), bot: BOT })
  await view.press(button('Open #7'))
  await view.press(button('Comment'))
  assert.equal(view.valueOf({ label: 'Comment' }), '')
  clean(view)
})
