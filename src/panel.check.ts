// `orca plugin check` renders the panel once per scenario. Requests are stubbed with made-up
// fixtures so check never shows (or depends on) the real bots on this computer.
import { defineCheck } from 'orca/testing'
import {
  BOT,
  liveBoardDetail,
  liveBoardSnapshot,
  longDecisionDetail,
  longDecisionSnapshot,
  richDetail,
  sampleDetail,
  sampleSnapshot,
  T0
} from './fixtures'

const unconfigured = sampleSnapshot({ actionWebhookConfigured: false, actionWebhookPreview: null })

const detailScenario = {
  persisted: { plugin: { expanded: 6 } },
  requests: {
    'board.snapshot': () =>
      sampleSnapshot({
        pending: [
          {
            actionId: 'act_demo',
            bot: BOT,
            itemNumber: 7,
            action: 'comment' as const,
            summary: 'Comment “Looks good”',
            sentAt: T0 - 4_000,
            baseVersion: 3,
            baseLastEventId: 'e70'
          }
        ]
      }),
    'board.detail': ({ number }: { number: number }) => richDetail(number)
  }
}

const longDecisionScenario = {
  persisted: { plugin: { expanded: 14 } },
  requests: {
    'board.snapshot': () => longDecisionSnapshot(),
    'board.detail': () => longDecisionDetail()
  }
}

const liveBoardScenario = {
  persisted: { plugin: { expanded: 18 } },
  requests: {
    'board.snapshot': () => liveBoardSnapshot(),
    'board.detail': ({ number }: { number: number }) => liveBoardDetail(number)
  }
}

export default defineCheck({
  // The v0.1.5 colour system on the live board the owner screenshotted: coloured KPI lanes (lit
  // when they hold work, receding at 0), an amber needs-you pill (amber means needs you only), a
  // calm neutral ◐ In progress hairline pill beside the green live "1 working" Spinner pill, a solid red failed worker, a green hairline on cards with a
  // running worker and a quiet one on idle #13, and the expanded WORKERS list (#18).
  live_board_colors: { theme: 'dark', ...liveBoardScenario },
  live_board_colors_light: { theme: 'light', ...liveBoardScenario },
  open_with_needs_you: {
    requests: { 'board.snapshot': () => sampleSnapshot() }
  },
  // The expanded-card layout (zones, Markdown comment, link chips) in both color schemes.
  detail_and_actions: { theme: 'dark', ...detailScenario },
  detail_and_actions_light: { theme: 'light', ...detailScenario },
  // Long CJK + English options with unbroken tokens (VIS_CLOUD_API_BASE) must wrap inside the
  // decision box in a narrow right sidebar, never run past its border.
  // Two questions, each a numbered group behind a Separator, with full-width option cards and an
  // amber "Choose" footer button on the recommended one (no white accent border or badge).
  long_decision_options: { theme: 'dark', ...longDecisionScenario },
  long_decision_options_light: { theme: 'light', ...longDecisionScenario },
  setup_unconfigured: {
    persisted: { plugin: { expanded: 6 } },
    requests: {
      'board.snapshot': () => unconfigured,
      'board.detail': ({ number }) => sampleDetail(number)
    }
  },
  closed_items: {
    persisted: { plugin: { filter: 'closed' } },
    requests: { 'board.snapshot': () => sampleSnapshot() }
  },
  // 1-click Bot Pill Strip (2-4 bots) with cached per-bot counts, amber warning outline on an
  // inactive bot that needs you, and a paused bot pill.
  bot_pill_strip_needs_you: {
    theme: 'dark',
    requests: {
      'board.snapshot': () =>
        sampleSnapshot({
          bots: [
            { name: BOT, agent: 'claude', paused: false },
            { name: 'Nova', agent: 'codex', paused: false },
            { name: 'Echo', agent: 'claude', paused: true }
          ],
          botSummaries: {
            [BOT]: { open: 4, needs_you: 1, in_progress: 1 },
            Nova: { open: 3, needs_you: 2, in_progress: 1 }
          }
        })
    }
  },
  // Two bots on the same agent (Rotta & ayuta on antigravity) get distinct, collision-free icons
  // while keeping amber needs-you warning styling without erasing each bot's own icon.
  bot_pill_strip_same_agent: {
    theme: 'dark',
    requests: {
      'board.snapshot': () =>
        sampleSnapshot({
          bot: 'Rotta',
          bots: [
            { name: 'Rotta', agent: 'antigravity', paused: false },
            { name: 'ayuta', agent: 'antigravity', paused: false }
          ],
          botSummaries: {
            Rotta: { open: 4, needs_you: 1, in_progress: 1 },
            ayuta: { open: 2, needs_you: 1, in_progress: 0 }
          }
        })
    }
  },
  // 5+ bots automatically fall back from the pill strip to `<Select label="Bot">`.
  many_bots_select: {
    requests: {
      'board.snapshot': () =>
        sampleSnapshot({
          bots: [
            { name: BOT, agent: 'claude', paused: false },
            { name: 'Nova', agent: 'codex', paused: false },
            { name: 'Zephyr', agent: 'claude', paused: false },
            { name: 'Echo', agent: 'codex', paused: false },
            { name: 'Orion', agent: 'claude', paused: false }
          ]
        })
    }
  },
  refresh_error: {
    requests: {
      'board.snapshot': () =>
        sampleSnapshot({
          error: 'orca bot list: Orca CLI not found at "orca"',
          items: [],
          fetchedAt: null,
          bot: null,
          bots: []
        })
    }
  }
})
