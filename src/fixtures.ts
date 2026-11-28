// Shared test and check fixtures. Shapes mirror real `orca bot ... --json` output; every name,
// title and URL here is made up.
import type { CliResult, CliRunner } from './orca-cli'
import { parseDetail, parseItem } from './orca-cli'
import { setupCommand } from './items'
import { emptyCounts, type ItemDetail, type ItemSummary, type Snapshot } from './types'

export const BOT = 'Atlas'
export const OTHER_BOT = 'Nova'
export const FAKE_WEBHOOK = 'https://hooks.example.test/webhook/abc123SECRETkey'
export const T0 = 1_790_000_000_000

export function envelope(result: unknown): string {
  return JSON.stringify({ id: 'req-1', ok: true, result, _meta: { runtimeId: 'rt-1' } })
}

export function errorEnvelope(code: string, message: string): string {
  return JSON.stringify({ id: 'req-1', ok: false, error: { code, message } })
}

export function rawBots(names: readonly string[] = [BOT]): unknown {
  return {
    bots: names.map((name, i) => ({
      id: `bot-${i}`,
      name,
      agent: 'claude',
      paused: false,
      linked: [],
      specialty: 'A helpful test bot.',
      chats: { count: 1, home: true }
    })),
    unreachable: []
  }
}

type RawItemInput = {
  number: number
  status: string
  title?: string
  version?: number
  lastEventId?: string
  question?: unknown
  links?: unknown[]
  closeNote?: string | null
  description?: string | null
  doneMeans?: string | null
  chatTitle?: string
  lastActivityAt?: number
}

export function rawItem(input: RawItemInput): Record<string, unknown> {
  const closed = input.status === 'done' || input.status === 'canceled'
  return {
    uid: `uid-${input.number}`,
    number: input.number,
    owner: { botId: 'bot-0', name: BOT },
    title: input.title ?? `Item ${input.number}`,
    description: input.description ?? null,
    doneMeans: input.doneMeans ?? null,
    status: input.status,
    chat: { id: 'chat-home', kind: 'home', title: input.chatTitle ?? 'Home' },
    madeBy: null,
    question: input.question ?? null,
    closeNote: input.closeNote ?? null,
    wait: null,
    links: input.links ?? [],
    version: input.version ?? 3,
    lastEventId: input.lastEventId ?? `e${input.number * 10}`,
    othersLastEventId: input.lastEventId ?? `e${input.number * 10}`,
    snoozedUntil: null,
    lastActivityAt: input.lastActivityAt ?? T0 - input.number * 60_000,
    createdAt: T0 - 86_400_000,
    updatedAt: input.lastActivityAt ?? T0 - input.number * 60_000,
    closedAt: closed ? T0 - 3_600_000 : null
  }
}

export const DECISION_QUESTION = 'Ship the migration tonight or wait for the review?'

export function rawQuestion(): unknown {
  return {
    eventId: 'e61',
    text: `Context.\n\n${DECISION_QUESTION}`,
    gist: 'The reviewer is out until Monday.',
    decisions: [
      {
        question: DECISION_QUESTION,
        replies: [
          { label: 'Wait for the review', detail: 'Safer; ships Monday', recommended: true },
          { label: 'Ship tonight', detail: 'Faster; small rollback risk', recommended: false }
        ]
      }
    ]
  }
}

export function dispatchLink(ref: string, state: string, title = `Worker ${ref}`): Record<string, unknown> {
  return {
    kind: 'dispatch',
    ref,
    latest: null,
    title,
    state,
    host: null,
    startedAt: T0 - 600_000,
    settledAt: state === 'working' ? null : T0 - 300_000,
    report: null,
    reason: null,
    pr: null
  }
}

/** Item #6 needs you, #7 is in progress, #5 waiting, #4 planned, #3 done, #2 canceled. */
export function rawItems(overrides: Partial<Record<number, Partial<RawItemInput>>> = {}): Record<string, unknown>[] {
  const base: RawItemInput[] = [
    {
      number: 7,
      status: 'in_progress',
      title: 'Build the billing export',
      links: [
        dispatchLink('ctx_a1', 'working', 'Implement CSV export'),
        dispatchLink('ctx_a2', 'completed', 'Design review')
      ]
    },
    {
      number: 6,
      status: 'needs_you',
      title: 'Database migration rollout',
      version: 14,
      lastEventId: 'e61',
      question: rawQuestion(),
      description: '## Plan\nRun the migration in two phases.',
      doneMeans: 'Migration applied in production with zero downtime',
      links: [dispatchLink('ctx_b1', 'failed', 'Dry run on staging')]
    },
    { number: 5, status: 'waiting', title: 'Wait for CI on the docs PR' },
    { number: 4, status: 'planned', title: 'Quarterly dependency upgrade' },
    { number: 3, status: 'done', title: 'Fix login redirect loop', closeNote: 'Merged and deployed.' },
    {
      number: 2,
      status: 'canceled',
      title: 'Old dashboard redesign',
      closeNote: 'Superseded by the new design system.'
    }
  ]
  return base.map((item) => rawItem({ ...item, ...(overrides[item.number] ?? {}) }))
}

export function rawItemList(items: Record<string, unknown>[], nextCursor?: string): unknown {
  const counts: Record<string, number> = {}
  for (const item of items) counts[String(item.status)] = (counts[String(item.status)] ?? 0) + 1
  return { botId: 'bot-0', botName: BOT, items, counts, ...(nextCursor ? { nextCursor } : {}) }
}

export function rawShow(item: Record<string, unknown>): unknown {
  return {
    item,
    events: [
      {
        id: 'e40',
        kind: 'made',
        actor: { kind: 'bot', botId: 'bot-0', chatId: 'chat-home' },
        data: { title: item.title, status: 'in_progress' },
        at: T0 - 7_200_000
      },
      {
        id: 'e41',
        kind: 'linked',
        actor: { kind: 'bot', botId: 'bot-0', chatId: 'chat-home' },
        data: { links: ['dispatch:ctx_b1'] },
        at: T0 - 7_000_000
      },
      {
        id: 'e50',
        kind: 'commented',
        actor: { kind: 'owner' },
        data: { text: 'Please double-check the rollback plan.' },
        at: T0 - 3_600_000
      },
      {
        id: 'e61',
        kind: 'status',
        actor: { kind: 'bot', botId: 'bot-0', chatId: 'chat-home' },
        data: { from: 'in_progress', to: 'needs_you' },
        at: T0 - 600_000
      }
    ]
  }
}

export type Route = (args: readonly string[]) => CliResult | string

export interface FakeRunner extends CliRunner {
  calls: string[][]
}

/** A CLI runner answered by `route`; a string answer is stdout with exit code 0. */
export function fakeRunner(route: Route): FakeRunner {
  const calls: string[][] = []
  const runner = (async (args: readonly string[]) => {
    calls.push([...args])
    const out = route(args)
    return typeof out === 'string' ? { stdout: out, stderr: '', exitCode: 0 } : out
  }) as FakeRunner
  runner.calls = calls
  return runner
}

/** Routes `bot list`, `bot item list` and `bot item show` to the given raw items. */
export function boardRoute(getItems: () => Record<string, unknown>[], bots: readonly string[] = [BOT]): Route {
  return (args) => {
    const [a, b, c, d] = args
    if (a === 'bot' && b === 'list') return envelope(rawBots(bots))
    if (a === 'bot' && b === 'item' && c === 'list') return envelope(rawItemList(getItems()))
    if (a === 'bot' && b === 'item' && c === 'show') {
      const item = getItems().find((i) => String(i.number) === d)
      return item ? envelope(rawShow(item)) : errorEnvelope('not_found', `No item ${d} on this computer.`)
    }
    return { stdout: '', stderr: `unexpected command: ${args.join(' ')}`, exitCode: 2 }
  }
}

export function sampleItems(): ItemSummary[] {
  return rawItems().map((raw) => parseItem(raw) as ItemSummary)
}

export function sampleDetail(number: number): ItemDetail {
  const raw = rawItems().find((i) => i.number === number)
  if (!raw) throw new Error(`no fixture item ${number}`)
  return parseDetail(rawShow(raw))
}

export function sampleSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  const items = sampleItems()
  const counts = emptyCounts()
  for (const item of items) counts[item.status] += 1
  counts.open = counts.needs_you + counts.in_progress + counts.waiting + counts.planned
  counts.closed = counts.done + counts.canceled
  return {
    bots: [
      { name: BOT, agent: 'claude', paused: false },
      { name: OTHER_BOT, agent: 'codex', paused: false }
    ],
    bot: BOT,
    items,
    counts,
    truncated: false,
    fetchedAt: T0,
    loading: false,
    error: null,
    actionWebhookConfigured: true,
    actionWebhookPreview: 'https://hooks.example.test/…',
    pending: [],
    notices: [],
    pollIntervalSec: 15,
    setupCommand: setupCommand(BOT),
    ...overrides
  }
}

export const MR_URL = 'https://git.example.test/team/demo-app/-/merge_requests/42'

/** A bot comment the way bots write them: a heading, bold, code, a link and a long list. */
export const RICH_COMMENT = [
  '### MR 1 created (`!42`) and the CI root cause',
  `- **MR 1**: [demo-app !42](${MR_URL}) (\`open\`, \`Mergeable: true\`)`,
  '- **MR 2**: waiting on the second branch',
  ...Array.from({ length: 10 }, (_, i) => `- step ${i + 1}: verified \`job-${i + 1}\` on staging`)
].join('\n')

/** Item `number`'s detail plus a URL link, a no-op status event, a URL `linked` event and a
 *  long Markdown comment, for the expanded-card layout. */
export function richDetail(number = 6): ItemDetail {
  const base = rawItems().find((i) => i.number === number)
  if (!base) throw new Error(`no fixture item ${number}`)
  const raw = {
    ...base,
    links: [...(base.links as unknown[]), { kind: 'url', ref: MR_URL, title: null, state: null }]
  }
  const bot = { kind: 'bot', botId: 'bot-0', chatId: 'chat-home' }
  const { events } = rawShow(raw) as { events: unknown[] }
  return parseDetail({
    item: raw,
    events: [
      ...events,
      { id: 'e62', kind: 'status', actor: bot, data: { from: 'needs_you', to: 'needs_you' }, at: T0 - 500_000 },
      { id: 'e63', kind: 'linked', actor: bot, data: { links: [`url:${MR_URL}`] }, at: T0 - 400_000 },
      { id: 'e64', kind: 'commented', actor: bot, data: { text: RICH_COMMENT }, at: T0 - 300_000 }
    ]
  })
}

/** Long CJK + English options with unbroken code tokens, as real bots write them; the narrow
 *  right sidebar must wrap every one inside the decision box. */
export const LONG_QUESTION_1 = 'C016 评论与审阅的 PostgreSQL 写者边界选择哪种方案？'
export const LONG_QUESTION_2 = '公开仓桌面端的云端 API 地址注入方式是否按推荐方案实施？'
export const LONG_OPTION_1 = '采纳推荐：vis-api (Rust) 单一写者，经内部 IPC 供 vis-canvas 调用，所有写入都走同一个事务边界'
export const LONG_OPTION_2 = '允许 vis-canvas (Node) 直连 PostgreSQL 写评论和收件箱'
export const LONG_OPTION_3 = '采纳推荐：源码默认空，仅由白名单环境变量 VIS_CLOUD_API_BASE 注入'
export const LONG_OPTION_4 =
  'Let users type a custom endpoint like VIS_CLOUD_API_BASE_OVERRIDE_FOR_SELF_HOSTED_DEPLOYMENTS in client settings'

export function rawLongQuestion(): unknown {
  return {
    eventId: 'e141',
    text: `${LONG_QUESTION_1}\n\n${LONG_QUESTION_2}`,
    gist: LONG_QUESTION_1,
    decisions: [
      {
        question: LONG_QUESTION_1,
        replies: [
          { label: LONG_OPTION_1, detail: '单一写者让审计与迁移只有一处入口；IPC 延迟可忽略', recommended: true },
          { label: LONG_OPTION_2, detail: null, recommended: false }
        ]
      },
      {
        question: LONG_QUESTION_2,
        replies: [
          { label: LONG_OPTION_3, detail: null, recommended: true },
          { label: LONG_OPTION_4, detail: 'Flexible, but every build can then point anywhere', recommended: false }
        ]
      }
    ]
  }
}

/** Item #14: a needs-you item with two questions of long options, a long title and worker. */
export function longDecisionSnapshot(): Snapshot {
  const raw = rawItem({
    number: 14,
    status: 'needs_you',
    title: '第一阶段 Wave 1+2 主人测试意见与第三批（Wave 3）推进方案 with a very-long-unbroken-ascii-token_ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    lastEventId: 'e141',
    question: rawLongQuestion(),
    lastActivityAt: T0 - 240_000,
    links: [
      dispatchLink(
        'ctx_c1',
        'completed',
        'Review Wave-2 local integration branch afdd6df3 (B3 + B4 + F3) against VIS_CLOUD_API_BASE handling'
      )
    ]
  })
  const item = parseItem(raw) as ItemSummary
  const base = sampleSnapshot()
  return {
    ...base,
    items: [item, ...base.items],
    counts: { ...base.counts, needs_you: base.counts.needs_you + 1, open: base.counts.open + 1 }
  }
}

export function longDecisionDetail(): ItemDetail {
  const raw = longDecisionSnapshot().items[0]
  return parseDetail(
    rawShow(
      rawItem({
        number: 14,
        status: 'needs_you',
        title: raw.title,
        lastEventId: 'e141',
        question: rawLongQuestion(),
        description: '结合已完成的第一阶段第一/二批成品与 C012–C018 RFC，输出可上手的主人实测指南。',
        doneMeans: '产出完整测试意见与第三批推进方案',
        links: [dispatchLink('ctx_c1', 'completed', raw.workers[0]?.title ?? 'Review')]
      })
    )
  )
}

/**
 * The live board from the v0.1.4 screenshot: three items in progress (#19 and #18 each with a
 * running worker and fresh activity, #13 idle with activity two days old), one needing you with a
 * failed worker, one waiting, one planned and one done. Counts match the items.
 */
function liveBoardRaws(): Record<string, unknown>[] {
  return [
    rawItem({
      number: 19,
      status: 'in_progress',
      title: 'Review QA bug fixes on the site',
      lastActivityAt: T0 - 10 * 60_000,
      links: [dispatchLink('ctx_l1', 'working', 'Review the QA fix branch')]
    }),
    rawItem({
      number: 18,
      status: 'in_progress',
      title: 'Fix QA bugs in the app',
      lastActivityAt: T0 - 12 * 60_000,
      links: [dispatchLink('ctx_l2', 'working', 'Fix import display name suffix'), dispatchLink('ctx_l3', 'completed', 'Reproduce the bugs')]
    }),
    rawItem({
      number: 13,
      status: 'in_progress',
      title: 'Take over the app workspace and triage CI',
      lastActivityAt: T0 - 2 * 86_400_000
    }),
    rawItem({
      number: 17,
      status: 'needs_you',
      title: 'Ship the migration tonight?',
      question: rawQuestion(),
      lastActivityAt: T0 - 30 * 60_000,
      links: [dispatchLink('ctx_l4', 'failed', 'Dry run on staging')]
    }),
    rawItem({ number: 16, status: 'waiting', title: 'Wait for CI on the docs PR', lastActivityAt: T0 - 3 * 3_600_000 }),
    rawItem({ number: 15, status: 'planned', title: 'Quarterly dependency upgrade', lastActivityAt: T0 - 86_400_000 }),
    rawItem({ number: 12, status: 'done', title: 'Fix login redirect loop', closeNote: 'Merged and deployed.' })
  ]
}

export function liveBoardSnapshot(): Snapshot {
  const raws = liveBoardRaws()
  const items = raws.map((r) => parseItem(r) as ItemSummary)
  const counts = emptyCounts()
  for (const item of items) counts[item.status] += 1
  counts.open = counts.needs_you + counts.in_progress + counts.waiting + counts.planned
  counts.closed = counts.done + counts.canceled
  return { ...sampleSnapshot(), items, counts }
}

/** Detail for an item of the live board, with its workers and the shared sample timeline. */
export function liveBoardDetail(number: number): ItemDetail {
  const raw = liveBoardRaws().find((r) => r.number === number)
  if (!raw) throw new Error(`no live board item ${number}`)
  return parseDetail(rawShow(raw))
}
