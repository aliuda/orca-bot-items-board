import { assert, test } from 'orca/testing'
import {
  buildPayload,
  deliver,
  describeError,
  maskWebhookUrl,
  normalizeWebhookUrl,
  redactUrls,
  summarizeAction,
  validateAction,
  WEBHOOK_SECRET_KEY,
  WebhookStore,
  type FetchLike,
  type WebhookPayload
} from './action-dispatcher'
import { BOT, DECISION_QUESTION, FAKE_WEBHOOK, sampleItems } from './fixtures'
import type { ActionRequest } from './types'

const item = (n: number) => sampleItems().find((i) => i.number === n)!

function payload(): WebhookPayload {
  return buildPayload(
    {
      bot: BOT,
      action: 'answer_decision',
      itemNumber: 6,
      decisionQuestion: DECISION_QUESTION,
      selectedOption: 'Wait for the review'
    },
    item(6),
    'act_1',
    new Date('2026-01-02T03:04:05.000Z')
  )
}

function scriptedFetch(script: (number | Error)[]) {
  const calls: { url: string; body: unknown; headers: Record<string, string> }[] = []
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers })
    const next = script[Math.min(calls.length - 1, script.length - 1)]!
    if (next instanceof Error) throw next
    return { status: next, text: async () => `status ${next} for ${url}` }
  }
  const sleeps: number[] = []
  const sleep = async (ms: number) => {
    sleeps.push(ms)
  }
  return { fetch, sleep, calls, sleeps }
}

test('builds the documented payload', () => {
  assert.deepEqual(payload(), {
    source: 'orca-bot-items-board',
    action_id: 'act_1',
    bot: BOT,
    action: 'answer_decision',
    item_number: 6,
    item_uid: 'uid-6',
    expected_version: 14,
    decision_question: DECISION_QUESTION,
    selected_option: 'Wait for the review',
    reply_text: null,
    note: null,
    reason: null,
    text: null,
    requested_at: '2026-01-02T03:04:05.000Z'
  })
  const cancel = buildPayload(
    { bot: BOT, action: 'cancel', itemNumber: 7, reason: '  dropped  ', note: 'ignored' },
    item(7),
    'a',
    new Date(0)
  )
  assert.equal(cancel.reason, 'dropped')
  assert.equal(cancel.note, null)
  assert.equal(summarizeAction(payload()), 'Answered “Wait for the review”')
})

test('validates each action against the item state', () => {
  const req = (r: Partial<ActionRequest>): ActionRequest => ({ bot: BOT, action: 'done', itemNumber: 7, ...r })
  assert.equal(validateAction(req({}), item(7)), null)
  assert.match(validateAction(req({}), undefined) ?? '', /not on the board/)
  assert.match(validateAction(req({ action: 'done', itemNumber: 3 }), item(3)) ?? '', /already closed/)
  assert.match(validateAction(req({ action: 'cancel' }), item(7)) ?? '', /needs a reason/)
  assert.equal(validateAction(req({ action: 'cancel', reason: 'no longer needed' }), item(7)), null)
  assert.match(validateAction(req({ action: 'comment', text: '   ' }), item(7)) ?? '', /Write a comment/)
  assert.equal(validateAction(req({ action: 'reopen', itemNumber: 3 }), item(3)), null)
  assert.match(validateAction(req({ action: 'reopen' }), item(7)) ?? '', /already open/)
  assert.match(
    validateAction(req({ action: 'answer_decision', decisionQuestion: 'q', selectedOption: 'a' }), item(7)) ?? '',
    /no longer waiting/
  )
  assert.match(
    validateAction(req({ action: 'answer_decision', itemNumber: 6, decisionQuestion: 'q' }), item(6)) ?? '',
    /Pick an option/
  )
  assert.match(validateAction(req({ action: 'comment', text: 'x'.repeat(4001) }), item(7)) ?? '', /limited/)
})

test('delivers on the first 2xx', async () => {
  const f = scriptedFetch([202])
  const result = await deliver(FAKE_WEBHOOK, payload(), f)
  assert.deepEqual(result, { ok: true, status: 202, attempts: 1, error: null })
  assert.equal(f.calls[0]?.url, FAKE_WEBHOOK)
  assert.equal((f.calls[0]?.body as WebhookPayload).action_id, 'act_1')
  assert.equal(f.calls[0]?.headers['content-type'], 'application/json')
  assert.deepEqual(f.sleeps, [])
})

test('retries 5xx, 408 and 429 with 0 / 600 / 1800 ms backoff', async () => {
  const f = scriptedFetch([503, 429, 200])
  const result = await deliver(FAKE_WEBHOOK, payload(), f)
  assert.equal(result.ok, true)
  assert.equal(result.attempts, 3)
  assert.deepEqual(f.sleeps, [600, 1800])

  const g = scriptedFetch([408, 500, 502])
  const failed = await deliver(FAKE_WEBHOOK, payload(), g)
  assert.equal(failed.ok, false)
  assert.equal(failed.attempts, 3)
  assert.equal(failed.status, 502)
  // The response echoed the URL; it never reaches the error text.
  assert.ok(!failed.error?.includes('hooks.example.test'))
  assert.match(failed.error ?? '', /HTTP 502: status 502 for \[redacted-url\]/)
})

test('fails fast on a non-retryable 4xx', async () => {
  const f = scriptedFetch([404, 200])
  const result = await deliver(FAKE_WEBHOOK, payload(), f)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 1)
  assert.equal(result.status, 404)
  assert.equal(f.calls.length, 1)
})

test('retries network errors and redacts URLs from nested causes', async () => {
  const cause = Object.assign(new Error(`connect ECONNREFUSED while calling ${FAKE_WEBHOOK}`), { code: 'ECONNREFUSED' })
  const err = new TypeError('fetch failed', { cause })
  const f = scriptedFetch([err, err, err])
  const result = await deliver(FAKE_WEBHOOK, payload(), f)
  assert.equal(result.ok, false)
  assert.equal(result.attempts, 3)
  assert.equal(f.calls.length, 3)
  assert.match(
    result.error ?? '',
    /fetch failed \(cause: code=ECONNREFUSED connect ECONNREFUSED while calling \[redacted-url\]\)/
  )
  assert.ok(!(result.error ?? '').includes('SECRET'))

  const aggregate = new AggregateError([new Error(`a ${FAKE_WEBHOOK}`), new Error('b')], 'all failed')
  const text = describeError(aggregate)
  assert.match(text, /AggregateError all failed \[a \[redacted-url\]; b\]/)
  assert.equal(redactUrls('see http://x.test/a?b=c and https://y.test'), 'see [redacted-url] and [redacted-url]')
})

test('normalizes and masks webhook URLs', () => {
  assert.deepEqual(normalizeWebhookUrl(`  ${FAKE_WEBHOOK} `), { url: FAKE_WEBHOOK })
  assert.ok('error' in normalizeWebhookUrl(''))
  assert.ok('error' in normalizeWebhookUrl('not a url'))
  assert.ok('error' in normalizeWebhookUrl('ftp://hooks.example.test/x'))
  assert.ok('error' in normalizeWebhookUrl('http://hooks.example.test/x'))
  assert.ok('url' in normalizeWebhookUrl('http://127.0.0.1:8080/hook'))
  assert.ok('error' in normalizeWebhookUrl('https://user:pw@hooks.example.test/x'))
  assert.equal(maskWebhookUrl(FAKE_WEBHOOK), 'https://hooks.example.test/…')
  assert.equal(maskWebhookUrl(null), null)
})

test('keeps per-bot URLs as one JSON map under a single secret', async () => {
  const data = new Map<string, string>()
  const store = new WebhookStore({
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k)
  })
  await store.set('Atlas', FAKE_WEBHOOK)
  await store.set('Nova', 'https://hooks.example.test/other')
  assert.deepEqual([...data.keys()], [WEBHOOK_SECRET_KEY])
  assert.deepEqual(JSON.parse(data.get(WEBHOOK_SECRET_KEY)!), {
    Atlas: FAKE_WEBHOOK,
    Nova: 'https://hooks.example.test/other'
  })
  assert.equal(await store.get('Atlas'), FAKE_WEBHOOK)
  await store.remove('Atlas')
  assert.equal(await store.get('Atlas'), null)
  await store.remove('Nova')
  assert.equal(data.size, 0)
  data.set(WEBHOOK_SECRET_KEY, '{corrupt')
  assert.equal(await store.get('Atlas'), null)
})
