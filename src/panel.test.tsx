// Mounts the real panel with a stand-in worker (mockHost `requests`) and drives it the way a
// person would: tabs, search, expanding an item, quick replies and the action forms.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import {
  BOT,
  DECISION_QUESTION,
  LONG_OPTION_1,
  LONG_OPTION_3,
  LONG_OPTION_4,
  LONG_QUESTION_1,
  LONG_QUESTION_2,
  longDecisionDetail,
  liveBoardSnapshot,
  longDecisionSnapshot,
  MR_URL,
  OTHER_BOT,
  rawItems,
  richDetail,
  sampleDetail,
  sampleSnapshot,
  T0
} from './fixtures'
import { parseItem } from './orca-cli'
import * as panel from './panel'
import type { ActionRequest, ActionResult, ItemDetail, ItemSummary, Snapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

function fakeWorker(
  initial: Snapshot = sampleSnapshot(),
  options: { actionOk?: boolean; detail?: (number: number) => ItemDetail } = {}
) {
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
      'board.detail': ({ number }) => (options.detail ?? sampleDetail)(number),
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
/** The expand control on an item card: an IconButton, so it matches by its accessible name. */
const opener = (n: number) => ({ role: 'button', label: `Open #${n}` })
/** The "Choose" Button in the footer of option `ri` of question `qi`, found by its key. */
const pick = (qi: number, ri: number) => ({ role: 'button', testId: `pick-r-${qi}-${ri}` })
/** The custom-reply Send Button of question `qi`. */
const send = (qi: number) => ({ role: 'button', testId: `send-${qi}` })
const settings = { role: 'button', label: 'Action Webhook settings' }
const botPill = (name: string) => ({ role: 'button', testId: `bot-${name}` })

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
  assert.equal(view.findAll({ role: 'button', label: /^Open #/ }).length, 1)

  await view.type({ label: 'Search items' }, 'nothing-matches-this', { replace: true })
  assert.ok(view.find({ type: 'EmptyState', label: 'No matching items' }))

  await view.select({ label: 'Item filter' }, 'needs_you')
  await view.type({ label: 'Search items' }, '', { replace: true })
  assert.ok(view.find({ text: '#6 Database migration rollout' }))
  assert.equal(view.findAll({ role: 'button', label: /^Open #/ }).length, 1)
  clean(view)
})

test('long decision options wrap as full-width text above a short Choose button', async () => {
  const w = fakeWorker(longDecisionSnapshot(), { detail: () => longDecisionDetail() })
  view = await mount(panel, { host: w.host })
  await view.press(opener(14))
  assert.ok(view.find({ text: LONG_QUESTION_1 }))
  assert.ok(view.find({ text: LONG_QUESTION_2 }))
  for (const label of [LONG_OPTION_1, LONG_OPTION_3, LONG_OPTION_4]) {
    // The whole option is a wrapping Text, never truncated, and no Button carries it as a label.
    const text = view.find({ type: 'Text', text: label })
    assert.ok(text, label)
    assert.notEqual(text?.props.truncate, true)
    assert.equal(view.find({ type: 'Button', text: new RegExp(label.slice(0, 12)) }), null)
  }
  // Every option is picked by a short "Choose" Button in its card's footer, named in its tooltip.
  assert.equal(view.findAll({ type: 'Button', text: 'Choose' }).length, 4)
  assert.equal(view.find(pick(1, 0))?.props.tooltip, `Choose “${LONG_OPTION_3}” (recommended)`)
  // Recommended options are amber, never the stark-white accent; their labels already say 推荐,
  // so no extra caption or badge repeats it.
  assert.equal(view.find(pick(1, 0))?.props.tone, 'warning')
  assert.equal(view.find(pick(1, 1))?.props.variant, 'outline')
  assert.equal(view.find({ text: '★ Recommended' }), null)
  assert.equal(view.find({ type: 'Badge', text: 'Recommended' }), null)
  // Two questions: numbered, each with its own Send, and a Separator between the groups.
  assert.ok(view.find({ text: 'QUESTION 1 OF 2' }))
  assert.ok(view.find({ text: 'QUESTION 2 OF 2' }))
  assert.ok(view.find({ text: '2 questions' }))
  assert.ok(view.findAll({ type: 'Separator' }).some((e) => e.path.endsWith('.qs-1')))
  assert.ok(view.find(send(0)))
  assert.ok(view.find(send(1)))
  await view.press(pick(1, 0))
  assert.equal(w.actions[0]?.decisionQuestion, LONG_QUESTION_2)
  assert.equal(w.actions[0]?.selectedOption, LONG_OPTION_3)
  clean(view)
})

test('expands an item and answers a decision with one press', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(opener(6))
  assert.ok(view.find({ text: 'Migration applied in production with zero downtime' }))
  assert.ok(view.find({ type: 'Markdown' }))
  assert.ok(view.find({ text: 'Please double-check the rollback plan.' }))
  assert.ok(view.find({ text: 'Dry run on staging' }))
  const recommended = view.find(pick(0, 0))
  assert.equal(recommended?.text, 'Choose')
  assert.equal(recommended?.props.variant, 'solid')
  assert.equal(recommended?.props.tone, 'warning')
  assert.equal(view.find(pick(0, 1))?.props.variant, 'outline')
  assert.ok(view.find({ text: 'Wait for the review' }))
  // A plain label gets a quiet amber caption, not a solid badge.
  assert.ok(view.find({ type: 'Text', text: '★ Recommended' }))
  assert.equal(view.find({ type: 'Badge', text: 'Recommended' }), null)
  // One question: no numbering and no question count.
  assert.equal(view.find({ text: /^QUESTION 1/ }), null)
  assert.ok(view.find({ text: 'Safer; ships Monday' }))

  await view.press(pick(0, 0))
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
  assert.equal(view.find(pick(0, 1))?.disabled, true)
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
  await view.press(opener(6))
  assert.equal(view.find(send(0))?.text, 'Send')
  assert.equal(view.find(send(0))?.disabled, true)
  await view.type({ label: 'Your own reply to question 1' }, 'Ship Monday morning instead')
  await view.press(send(0))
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
  await view.press(opener(7))
  await view.press(button('Mark done'))
  await view.type({ label: 'Done note (optional)' }, 'Exported and verified')
  await view.press(button('Confirm done'))
  assert.deepEqual(w.actions, [{ bot: BOT, action: 'done', itemNumber: 7, note: 'Exported and verified' }])
  clean(view)
})

test('Cancel asks for a reason before it can be confirmed', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(opener(7))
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
  await view.press(opener(7))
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
  await view.press(opener(3))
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
  await view.press(opener(7))
  assert.equal(view.find(button('Mark done'))?.disabled, true)
  assert.ok(view.find({ text: /Actions are off until the Action Webhook is set up/ }))

  const field = view.find({ label: 'Action webhook URL' })
  assert.equal(field?.props.type, 'password')
  await view.type({ label: 'Action webhook URL' }, 'https://hooks.example.test/webhook/xyz')
  await view.press(button('Save webhook'))
  assert.deepEqual(w.saves, [{ bot: BOT, url: 'https://hooks.example.test/webhook/xyz' }])
  // The section goes away; the settings button brings it back with only the masked origin.
  assert.equal(view.find({ label: 'Action Webhook' }), null)
  await view.press(settings)
  assert.equal(view.valueOf({ label: 'Action Webhook' }), true)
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

test('2-4 bots render a 1-click Bot Pill Strip with cached counts and no Select dropdown', async () => {
  const w = fakeWorker(
    sampleSnapshot({
      bots: [
        { name: BOT, agent: 'claude', paused: false },
        { name: OTHER_BOT, agent: 'codex', paused: false },
        { name: 'Echo', agent: 'claude', paused: true }
      ],
      botSummaries: {
        [BOT]: { open: 4, needs_you: 1, in_progress: 1 },
        [OTHER_BOT]: { open: 3, needs_you: 2, in_progress: 1 }
      }
    })
  )
  view = await mount(panel, { host: w.host })
  assert.equal(view.find({ label: 'Bot' }), null)
  const atlas = view.find(botPill(BOT))!
  const nova = view.find(botPill(OTHER_BOT))!
  const echo = view.find(botPill('Echo'))!
  assert.equal(atlas.props.variant, 'solid')
  assert.equal(atlas.props.tone, 'accent')
  assert.equal(atlas.text, `${BOT} · ● 1`)
  assert.equal(nova.props.variant, 'outline')
  assert.equal(nova.props.tone, 'warning')
  // Each active/unpaused bot keeps its own distinctive non-generic icon (never overwritten with `bot` or `bell`).
  assert.notEqual(atlas.props.icon, 'bot')
  assert.notEqual(nova.props.icon, 'bot')
  assert.notEqual(nova.props.icon, 'bell')
  assert.notEqual(atlas.props.icon, nova.props.icon)
  assert.equal(nova.text, `${OTHER_BOT} · ● 2`)
  assert.equal(echo.props.variant, 'ghost')
  assert.equal(echo.props.tone, 'neutral')
  assert.equal(echo.props.icon, 'pause')
  assert.equal(echo.text, 'Echo (paused)')

  // One press switches immediately: Nova becomes solid accent, Atlas recedes to outline warning (it has needs_you),
  // and Nova keeps the exact same distinctive icon when active.
  const novaIconBefore = nova.props.icon
  await view.press(botPill(OTHER_BOT))
  assert.deepEqual(w.selects, [OTHER_BOT])
  assert.equal(view.find(botPill(OTHER_BOT))?.props.variant, 'solid')
  assert.equal(view.find(botPill(OTHER_BOT))?.props.tone, 'accent')
  assert.equal(view.find(botPill(OTHER_BOT))?.props.icon, novaIconBefore)
  assert.equal(view.find(botPill(BOT))?.props.variant, 'outline')
  assert.equal(view.find(botPill(BOT))?.props.tone, 'warning')
  clean(view)
})

test('bots sharing the same agent (e.g. Rotta and ayuta on antigravity) get distinct avatar icons', async () => {
  const w = fakeWorker(
    sampleSnapshot({
      bot: 'Rotta',
      bots: [
        { name: 'Rotta', agent: 'antigravity', paused: false },
        { name: 'ayuta', agent: 'antigravity', paused: false }
      ],
      botSummaries: {
        Rotta: { open: 4, needs_you: 1, in_progress: 2 },
        ayuta: { open: 2, needs_you: 1, in_progress: 0 }
      }
    })
  )
  view = await mount(panel, { host: w.host })
  const rotta = view.find(botPill('Rotta'))!
  const ayuta = view.find(botPill('ayuta'))!
  assert.notEqual(rotta.props.icon, ayuta.props.icon)
  assert.notEqual(rotta.props.icon, 'bot')
  assert.notEqual(ayuta.props.icon, 'bot')
  assert.notEqual(ayuta.props.icon, 'bell')
  assert.equal(ayuta.props.tone, 'warning')
  assert.equal(ayuta.text, 'ayuta · ● 1')
  clean(view)
})

test('a bot switch pushed by the worker drops the old bot’s open item and drafts', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  await view.press(opener(7))
  await view.press(button('Comment'))
  await view.type({ label: 'Comment' }, 'meant for the first bot')
  await view.post('board.updated', { ...w.current(), bot: OTHER_BOT })
  assert.equal(view.find({ label: 'Comment' }), null)
  assert.ok(view.find(opener(7)))
  // Coming back does not resurrect the old draft.
  await view.post('board.updated', { ...w.current(), bot: BOT })
  await view.press(opener(7))
  await view.press(button('Comment'))
  assert.equal(view.valueOf({ label: 'Comment' }), '')
  clean(view)
})

test('the needs-you preview shows only while the card is collapsed', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  assert.ok(view.find({ text: `Needs you: ${DECISION_QUESTION}` }))
  await view.press(opener(6))
  assert.equal(view.find({ text: `Needs you: ${DECISION_QUESTION}` }), null)
  assert.ok(view.find({ text: DECISION_QUESTION }))
  assert.ok(view.find({ role: 'button', label: 'Hide #6' }))
  clean(view)
})

test('the expanded card zones its content, renders Markdown and links, and quiets the timeline', async () => {
  const w = fakeWorker(sampleSnapshot(), { detail: richDetail })
  view = await mount(panel, { host: w.host })
  await view.press(opener(6))
  for (const label of ['DESCRIPTION', 'WORKERS · 1', 'LINKS', 'ACTIVITY']) assert.ok(view.find({ text: label }), label)
  assert.ok(view.find({ text: 'Migration applied in production with zero downtime' }))

  // The URL link is a chip and the linked event a link, both with a short label.
  const links = view.findAll({ type: 'Link' })
  assert.equal(links.filter((l) => l.props.href === MR_URL && l.text === 'demo-app !42').length, 2)
  // Worker refs read as the worker's title, not `dispatch:ctx_b1`.
  assert.ok(view.find({ text: /^Linked Dry run on staging/ }))

  // Comments go through Markdown with headings demoted; no raw Markdown reaches a Text.
  const comment = () =>
    view!.findAll({ type: 'Markdown' }).map((m) => String(m.props.content)).find((c) => c.includes('MR 1 created'))
  assert.match(comment() ?? '', /^\*\*MR 1 created \(`!42`\) and the CI root cause\*\*/)
  assert.ok(!view.findAll({ type: 'Markdown' }).some((m) => String(m.props.content).includes('###')))
  assert.deepEqual(
    view.findAll({ type: 'Text' }).filter((t) => /###|\*\*|\]\(/.test(t.text)),
    []
  )

  // The no-op status change is dropped; the real one stays.
  assert.equal(view.find({ text: /Needs you → Needs you/ }), null)
  assert.ok(view.find({ text: /^In progress → Needs you/ }))

  // Long comments preview 8 lines, then Show more / Show less.
  assert.ok(!comment()?.includes('step 10'))
  await view.press(button('Show more'))
  assert.ok(comment()?.includes('step 10'))
  await view.press(button('Show less'))
  assert.ok(!comment()?.includes('step 10'))
  clean(view)
})

test('several questions are numbered groups with a Send each', async () => {
  const two = rawItems({
    6: {
      question: {
        eventId: 'e61',
        gist: null,
        decisions: [
          { question: 'First?', replies: [{ label: 'Yes', recommended: true }] },
          { question: 'Second?', replies: [{ label: 'No', recommended: false }] }
        ]
      }
    }
  }).map((raw) => parseItem(raw) as ItemSummary)
  const w = fakeWorker(sampleSnapshot({ items: two }))
  view = await mount(panel, { host: w.host })
  await view.press(opener(6))
  assert.ok(view.find({ text: 'QUESTION 1 OF 2' }))
  assert.ok(view.find({ text: 'QUESTION 2 OF 2' }))
  assert.equal(view.find(send(1))?.props.tooltip, 'Send your reply to question 2')
  await view.type({ label: 'Your own reply to question 2' }, 'Not yet')
  await view.press(send(1))
  assert.equal(w.actions[0]?.decisionQuestion, 'Second?')
  assert.equal(w.actions[0]?.replyText, 'Not yet')
  clean(view)
})

test('a configured webhook stays hidden until the settings button opens it', async () => {
  const w = fakeWorker()
  view = await mount(panel, { host: w.host })
  assert.equal(view.find({ label: 'Action Webhook' }), null)
  await view.press(settings)
  assert.equal(view.valueOf({ label: 'Action Webhook' }), true)
  await view.press(settings)
  assert.equal(view.find({ label: 'Action Webhook' }), null)
  clean(view)
})

test('only the newest notice from the last two minutes shows', async () => {
  const now = Date.now()
  const w = fakeWorker(
    sampleSnapshot({
      notices: [
        { id: 'n3', tone: 'success', text: '#6 updated by the bot (Mark done).', at: now - 1_000 },
        { id: 'n2', tone: 'success', text: '#7 updated by the bot (Reopen).', at: now - 5_000 },
        { id: 'n1', tone: 'warning', text: 'An old notice.', at: now - 5 * 60_000 }
      ]
    })
  )
  view = await mount(panel, { host: w.host })
  assert.ok(view.find({ text: '#6 updated by the bot (Mark done).' }))
  assert.equal(view.find({ text: '#7 updated by the bot (Reopen).' }), null)
  assert.equal(view.find({ text: 'An old notice.' }), null)
  clean(view)
})

test('KPI lanes, status pills and worker activity carry distinct semantic colours', async () => {
  const w = fakeWorker(liveBoardSnapshot())
  view = await mount(panel, { host: w.host, theme: 'dark' })
  const lane = (key: string) => view!.find({ testId: `kpi-${key}` })!
  // Lanes with work light up in their own colour; an empty lane would recede.
  assert.equal(lane('needs_you').props.border, 'warning')
  assert.equal(lane('needs_you').props.background, 'warning')
  assert.equal(lane('in_progress').props.border, 'success')
  assert.equal(lane('in_progress').props.background, 'success')
  assert.equal(lane('in_progress').text.replace(/\s+/g, ''), '◐Inprogress3')
  assert.equal(lane('waiting').props.border, 'accent')
  assert.equal(lane('planned').props.background, 'muted')

  // No Badge in the panel is the stark-white accent: header bot pill, status, pending, workers.
  assert.equal(view.findAll({ type: 'Badge' }).filter((b) => b.props.tone === 'accent').length, 0)
  assert.equal(view.find({ type: 'Badge', text: BOT })?.props.tone, 'neutral')
  assert.equal(view.find({ testId: 'status-17' })?.props.tone, 'warning')
  // In progress (#19) is a calm hairline pill with ◐ in foreground colour, not green and not a
  // Badge, so it contrasts with the green tinted "1 working" Spinner pill beside it.
  const inProgress = view.find({ testId: 'status-19' })!
  assert.equal(inProgress.type, 'Box')
  assert.equal(inProgress.props.border, true)
  assert.equal(inProgress.props.background, 'none')
  assert.equal(inProgress.text.replace(/\s+/g, ''), '◐Inprogress')
  // (The green ◐ of the lit In progress KPI lane is the only green ◐ on the board.)
  const neutralText = (text: string) =>
    view!.findAll({ type: 'Text', text }).filter((t) => t.props.tone === 'neutral' && t.props.muted !== true)
  assert.ok(neutralText('◐').length >= 1)
  assert.ok(neutralText('In progress').length >= 1)
  assert.equal(view.findAll({ type: 'Text', text: 'In progress' }).filter((t) => t.props.tone === 'success').length, 0)
  assert.equal(view.findAll({ type: 'Text', text: '◐' }).filter((t) => t.props.tone === 'success').length, 1)
  assert.equal(view.findAll({ type: 'Badge', text: 'In progress' }).length, 0)
  assert.equal(view.findAll({ type: 'Badge', text: 'Waiting' }).length, 0)

  // A running worker is a green-tinted live pill with a Spinner; a failure is solid red.
  const working = view.findAll({ type: 'Box', text: '1 working' })
  assert.equal(working.length, 2)
  assert.equal(working[0]!.props.border, 'success')
  assert.equal(working[0]!.props.background, 'success')
  assert.ok(view.find({ type: 'Spinner', label: '1 working' }))
  assert.equal(view.find({ type: 'Badge', text: '1 failed' })?.props.tone, 'danger')
  assert.equal(view.find({ type: 'Box', text: /1 completed$/ })?.props.border, true)

  // Cards: amber for needs you, green while a worker runs, quiet for idle in-progress #13.
  // Finders return innermost matches, so count card hairlines in the drawn tree: one amber
  // (#17), two green (#19, #18 run workers) and three quiet (#13 idle, #16, #15).
  const tree = JSON.stringify(view.tree())
  const cardsWith = (border: string) => tree.split(`"border":${border},"background":"card","radius":"lg"`).length - 1
  assert.equal(cardsWith('"warning"'), 1)
  assert.equal(cardsWith('"success"'), 2)
  assert.equal(cardsWith('true'), 3)
  assert.ok(view.summary().some((line) => line.startsWith('Box warning "#17 ')))
  // Fresh activity reads live; stale activity is muted.
  const activity = view.findAll({ type: 'Text', text: /Active/ })
  assert.ok(activity.some((t) => t.props.tone === 'success' && /^● Active/.test(t.text)))
  assert.ok(activity.some((t) => t.props.muted === true))
  clean(view)
})

test('an empty lane recedes to a muted count', async () => {
  const snap = liveBoardSnapshot()
  const w = fakeWorker({ ...snap, counts: { ...snap.counts, waiting: 0 } })
  view = await mount(panel, { host: w.host })
  const waiting = view.find({ testId: 'kpi-waiting' })!
  assert.equal(waiting.props.border, true)
  assert.equal(waiting.props.background, 'none')
  clean(view)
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

test('single bot-pill click updates active pill immediately, ignores stale pushes, and uses cache on return', async () => {
  const atlasSnap = sampleSnapshot()
  const novaItem: ItemSummary = { ...atlasSnap.items[0]!, number: 99, title: 'Nova exclusive task' }
  const novaSnap = sampleSnapshot({
    bot: OTHER_BOT,
    items: [novaItem],
    counts: { needs_you: 0, in_progress: 1, waiting: 0, planned: 0, done: 0, canceled: 0, open: 1, closed: 0 }
  })

  const pendingSelects: { bot: string; gate: ReturnType<typeof deferred<Snapshot>> }[] = []
  const host = mockHost({
    requests: {
      'board.snapshot': () => atlasSnap,
      'board.selectBot': ({ bot }) => {
        const gate = deferred<Snapshot>()
        pendingSelects.push({ bot, gate })
        return gate.promise
      },
      'board.detail': ({ number }) => sampleDetail(number)
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.find(botPill(BOT))?.props.variant, 'solid')

  // One click to switch to OTHER_BOT while worker RPC is still in flight.
  const firstSwitch = view.press(botPill(OTHER_BOT))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pendingSelects.length, 1)
  // Active pill and header badge update immediately (no snap-back to Atlas) and show a loading Skeleton.
  assert.equal(view.find(botPill(OTHER_BOT))?.props.variant, 'solid')
  assert.equal(view.find(botPill(OTHER_BOT))?.props.tone, 'accent')
  assert.notEqual(view.find(botPill(BOT))?.props.variant, 'solid')
  assert.equal(view.find({ type: 'Badge', text: OTHER_BOT })?.text, OTHER_BOT)
  assert.ok(view.find({ type: 'Skeleton' }))

  // A stale `board.updated` for the old bot arriving mid-switch must NOT snap the switcher back!
  const stalePost = view.post('board.updated', { ...atlasSnap, loading: true })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(view.find(botPill(OTHER_BOT))?.props.variant, 'solid')
  assert.equal(view.find({ text: '#6 Database migration rollout' }), null)

  // Worker resolves with Nova's data.
  pendingSelects[0]!.gate.resolve(novaSnap)
  await Promise.all([firstSwitch, stalePost])
  assert.equal(view.find(botPill(OTHER_BOT))?.props.variant, 'solid')
  assert.ok(view.find({ text: '#99 Nova exclusive task' }))

  // Switch back to Atlas while worker RPC is still in flight: cached Atlas items render immediately!
  const backSwitch = view.press(botPill(BOT))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(pendingSelects.length, 2)
  assert.equal(view.find(botPill(BOT))?.props.variant, 'solid')
  assert.ok(view.find({ text: '#6 Database migration rollout' }))
  assert.equal(view.find({ type: 'Skeleton' }), null)

  pendingSelects[1]!.gate.resolve(atlasSnap)
  await backSwitch
  assert.equal(view.find(botPill(BOT))?.props.variant, 'solid')
  clean(view)
})

test('5+ bots fall back to Select dropdown and switch reliably in one selection', async () => {
  const fiveBots = [
    { name: BOT, agent: 'claude', paused: false },
    { name: OTHER_BOT, agent: 'codex', paused: false },
    { name: 'Zephyr', agent: 'claude', paused: false },
    { name: 'Echo', agent: 'codex', paused: false },
    { name: 'Orion', agent: 'claude', paused: false }
  ]
  const atlasSnap = sampleSnapshot({ bots: fiveBots })
  const novaSnap = sampleSnapshot({
    bots: fiveBots,
    bot: OTHER_BOT,
    items: [{ ...atlasSnap.items[0]!, number: 88, title: 'Orion-era Nova task' }]
  })

  const gate = deferred<Snapshot>()
  const host = mockHost({
    requests: {
      'board.snapshot': () => atlasSnap,
      'board.selectBot': () => gate.promise
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.find(botPill(BOT)), null)
  assert.equal(view.valueOf({ label: 'Bot' }), BOT)

  const switching = view.select({ label: 'Bot' }, OTHER_BOT)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(view.valueOf({ label: 'Bot' }), OTHER_BOT)
  const stale = view.post('board.updated', { ...atlasSnap, loading: true })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(view.valueOf({ label: 'Bot' }), OTHER_BOT)

  gate.resolve(novaSnap)
  await Promise.all([switching, stale])
  assert.equal(view.valueOf({ label: 'Bot' }), OTHER_BOT)
  assert.ok(view.find({ text: '#88 Orion-era Nova task' }))
  clean(view)
})

test('rapid bot switches ignore out-of-order selectBot responses and stale item details', async () => {
  const thirdBot = 'Zephyr'
  const bots = [
    { name: BOT, agent: 'claude', paused: false },
    { name: OTHER_BOT, agent: 'codex', paused: false },
    { name: thirdBot, agent: 'claude', paused: false }
  ]
  const atlasSnap = sampleSnapshot({ bots })
  const novaSnap = sampleSnapshot({
    bots,
    bot: OTHER_BOT,
    items: [{ ...atlasSnap.items[0]!, number: 11, title: 'Nova stale item' }]
  })
  const zephyrSnap = sampleSnapshot({
    bots,
    bot: thirdBot,
    items: [{ ...atlasSnap.items[0]!, number: 22, title: 'Zephyr target item' }]
  })

  const selectGates = new Map<string, ReturnType<typeof deferred<Snapshot>>>()
  const detailGate = deferred<ItemDetail>()
  const host = mockHost({
    requests: {
      'board.snapshot': () => atlasSnap,
      'board.selectBot': ({ bot }) => {
        const gate = deferred<Snapshot>()
        selectGates.set(bot, gate)
        return gate.promise
      },
      'board.detail': () => detailGate.promise
    }
  })

  view = await mount(panel, { host })
  // Expand item #6 on Atlas so a slow detail request is in flight.
  const openPress = view.press(opener(6))
  await new Promise((r) => setTimeout(r, 10))
  // Rapidly switch Atlas -> Nova -> Zephyr via 1-click pills.
  const toNova = view.press(botPill(OTHER_BOT))
  await new Promise((r) => setTimeout(r, 10))
  const toZephyr = view.press(botPill(thirdBot))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(view.find(botPill(thirdBot))?.props.variant, 'solid')

  // Resolve Zephyr first, then out-of-order Nova, then stale Atlas detail.
  selectGates.get(thirdBot)!.resolve(zephyrSnap)
  await new Promise((r) => setTimeout(r, 10))
  selectGates.get(OTHER_BOT)!.resolve(novaSnap)
  detailGate.resolve(sampleDetail(6))
  await Promise.all([openPress, toNova, toZephyr])

  assert.equal(view.find(botPill(thirdBot))?.props.variant, 'solid')
  assert.ok(view.find({ text: '#22 Zephyr target item' }), JSON.stringify(view.summary()))
  assert.equal(view.find({ text: '#11 Nova stale item' }), null)
  assert.equal(view.find({ text: 'Migration applied in production with zero downtime' }), null)
  clean(view)
})
