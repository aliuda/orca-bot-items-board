// Sends owner actions to a bot's `webhook.call` automation. The webhook URL is a credential:
// anyone holding it can start a bot run. It lives only in the plugin's encrypted secrets, is
// never logged, and every error message passes through redactUrls before it leaves this file.
import { isOpenStatus, type ActionKind, type ActionRequest, type ItemSummary } from './types'

export const RETRY_DELAYS_MS: readonly number[] = [0, 600, 1800]
export const REQUEST_TIMEOUT_MS = 15_000
export const WEBHOOK_SECRET_KEY = 'actionWebhooks'
export const PAYLOAD_SOURCE = 'orca-bot-items-board'
export const TEXT_MAX = 4_000

export interface WebhookPayload {
  source: typeof PAYLOAD_SOURCE
  action_id: string
  bot: string
  action: ActionKind
  item_number: number
  item_uid: string
  expected_version: number
  decision_question: string | null
  selected_option: string | null
  reply_text: string | null
  note: string | null
  reason: string | null
  text: string | null
  requested_at: string
}

// ---------- redaction ----------

const URL_PATTERN = /https?:\/\/[^\s"'<>`)\]]+/gi

export function redactUrls(text: string): string {
  return text.replace(URL_PATTERN, '[redacted-url]')
}

/** Flattens an error and its `cause` / AggregateError chain into one redacted line. */
export function describeError(err: unknown, depth = 0, seen: Set<unknown> = new Set()): string {
  if (err === null || err === undefined || depth > 5 || seen.has(err)) return ''
  if (typeof err !== 'object') return redactUrls(String(err))
  seen.add(err)
  const rec = err as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown; errors?: unknown }
  const tokens: string[] = []
  if (typeof rec.name === 'string' && rec.name && !['Error', 'TypeError'].includes(rec.name)) tokens.push(rec.name)
  if (typeof rec.code === 'string' && rec.code) tokens.push(`code=${rec.code}`)
  if (typeof rec.message === 'string' && rec.message.trim()) tokens.push(rec.message.trim())
  if (Array.isArray(rec.errors)) {
    const inner = rec.errors
      .slice(0, 3)
      .map((e) => describeError(e, depth + 1, seen))
      .filter(Boolean)
    if (inner.length) tokens.push(`[${inner.join('; ')}]`)
  }
  let line = tokens.join(' ') || 'unknown error'
  const cause = describeError(rec.cause, depth + 1, seen)
  if (cause) line += ` (cause: ${cause})`
  return redactUrls(line)
}

// ---------- webhook URL handling ----------

export function normalizeWebhookUrl(input: string): { url: string } | { error: string } {
  const trimmed = input.trim()
  if (!trimmed) return { error: 'Paste the webhook URL from the automation card (Copy URL).' }
  if (/\s/.test(trimmed)) return { error: 'The URL must not contain spaces.' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { error: 'That is not a valid URL.' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: 'The URL must start with https://' }
  if (parsed.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    return { error: 'Use the https:// URL; plain http is only allowed for localhost.' }
  }
  if (parsed.username || parsed.password) return { error: 'The URL must not embed a user name or password.' }
  return { url: parsed.toString() }
}

/** Origin plus an ellipsis: enough to recognise the service, never the key. */
export function maskWebhookUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}/…`
  } catch {
    return '••••'
  }
}

export interface SecretsLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

/** Per-bot webhook URLs, kept as one JSON map under a single encrypted secret. */
export class WebhookStore {
  constructor(private readonly secrets: SecretsLike) {}

  private async readAll(): Promise<Record<string, string>> {
    const raw = await this.secrets.get(WEBHOOK_SECRET_KEY)
    if (!raw) return {}
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
      const out: Record<string, string> = {}
      for (const [bot, url] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof url === 'string' && url) out[bot] = url
      }
      return out
    } catch {
      return {}
    }
  }

  async get(bot: string): Promise<string | null> {
    return (await this.readAll())[bot] ?? null
  }

  async set(bot: string, url: string): Promise<void> {
    const all = await this.readAll()
    all[bot] = url
    await this.secrets.set(WEBHOOK_SECRET_KEY, JSON.stringify(all))
  }

  async remove(bot: string): Promise<void> {
    const all = await this.readAll()
    if (!(bot in all)) return
    delete all[bot]
    if (Object.keys(all).length === 0) await this.secrets.delete(WEBHOOK_SECRET_KEY)
    else await this.secrets.set(WEBHOOK_SECRET_KEY, JSON.stringify(all))
  }
}

// ---------- validation & payload ----------

function clean(value: string | undefined): string {
  return (value ?? '').trim()
}

/** Null when the request is valid for this item, else a message for the owner. */
export function validateAction(req: ActionRequest, item: ItemSummary | undefined): string | null {
  if (!item) return `Item #${req.itemNumber} is not on the board any more; refresh and try again.`
  const fields = [req.decisionQuestion, req.selectedOption, req.replyText, req.note, req.reason, req.text]
  if (fields.some((f) => (f ?? '').length > TEXT_MAX)) return `Text is limited to ${TEXT_MAX} characters.`
  const open = isOpenStatus(item.status)
  switch (req.action) {
    case 'answer_decision': {
      if (item.status !== 'needs_you') return `#${item.number} is no longer waiting for your answer.`
      if (!clean(req.decisionQuestion)) return 'Pick which question you are answering.'
      if (!clean(req.selectedOption) && !clean(req.replyText)) return 'Pick an option or write a reply.'
      return null
    }
    case 'done':
      return open ? null : `#${item.number} is already closed.`
    case 'cancel':
      if (!open) return `#${item.number} is already closed.`
      return clean(req.reason) ? null : 'Cancel needs a reason.'
    case 'comment':
      return clean(req.text) ? null : 'Write a comment first.'
    case 'reopen':
      return open ? `#${item.number} is already open.` : null
    default:
      return 'Unknown action.'
  }
}

export function buildPayload(
  req: ActionRequest,
  item: ItemSummary,
  actionId: string,
  requestedAt: Date
): WebhookPayload {
  const opt = (value: string | undefined): string | null => clean(value) || null
  const isAnswer = req.action === 'answer_decision'
  return {
    source: PAYLOAD_SOURCE,
    action_id: actionId,
    bot: req.bot,
    action: req.action,
    item_number: item.number,
    item_uid: item.uid,
    expected_version: item.version,
    decision_question: isAnswer ? opt(req.decisionQuestion) : null,
    selected_option: isAnswer ? opt(req.selectedOption) : null,
    reply_text: isAnswer ? opt(req.replyText) : null,
    note: req.action === 'done' || req.action === 'reopen' ? opt(req.note) : null,
    reason: req.action === 'cancel' ? opt(req.reason) : null,
    text: req.action === 'comment' ? opt(req.text) : null,
    requested_at: requestedAt.toISOString()
  }
}

function short(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function summarizeAction(payload: WebhookPayload): string {
  switch (payload.action) {
    case 'answer_decision':
      return payload.selected_option
        ? `Answered “${short(payload.selected_option)}”`
        : `Replied “${short(payload.reply_text ?? '')}”`
    case 'done':
      return 'Mark done'
    case 'cancel':
      return 'Cancel'
    case 'comment':
      return `Comment “${short(payload.text ?? '')}”`
    case 'reopen':
      return 'Reopen'
  }
}

// ---------- delivery ----------

export interface FetchResponseLike {
  status: number
  text(): Promise<string>
}

export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<FetchResponseLike>

export interface DeliveryDeps {
  fetch: FetchLike
  sleep: (ms: number) => Promise<void>
  delays?: readonly number[]
  timeoutMs?: number
}

export interface DeliveryResult {
  ok: boolean
  status: number | null
  attempts: number
  error: string | null
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

/** POSTs the payload; retries network errors, 408, 429 and 5xx; fails fast on other 4xx. */
export async function deliver(url: string, payload: WebhookPayload, deps: DeliveryDeps): Promise<DeliveryResult> {
  const delays = deps.delays ?? RETRY_DELAYS_MS
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS
  const body = JSON.stringify(payload)
  let lastError = 'not sent'
  let lastStatus: number | null = null
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]! > 0) await deps.sleep(delays[attempt]!)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await deps.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-orca-bot-items-action': payload.action_id },
        body,
        signal: controller.signal
      })
      lastStatus = response.status
      if (response.status >= 200 && response.status < 300) {
        return { ok: true, status: response.status, attempts: attempt + 1, error: null }
      }
      let detail = ''
      try {
        detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200)
      } catch {
        detail = ''
      }
      lastError = redactUrls(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
      if (!isRetryableStatus(response.status)) {
        return { ok: false, status: response.status, attempts: attempt + 1, error: lastError }
      }
    } catch (err) {
      lastStatus = null
      lastError = controller.signal.aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s` : describeError(err)
    } finally {
      clearTimeout(timer)
    }
  }
  return { ok: false, status: lastStatus, attempts: delays.length, error: lastError }
}
