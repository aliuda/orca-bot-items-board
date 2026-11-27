// `orca plugin check` renders the panel once per scenario. Requests are stubbed with made-up
// fixtures so check never shows (or depends on) the real bots on this computer.
import { defineCheck } from 'orca/testing'
import { BOT, richDetail, sampleDetail, sampleSnapshot, T0 } from './fixtures'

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

export default defineCheck({
  open_with_needs_you: {
    requests: { 'board.snapshot': () => sampleSnapshot() }
  },
  // The expanded-card layout (zones, Markdown comment, link chips) in both color schemes.
  detail_and_actions: { theme: 'dark', ...detailScenario },
  detail_and_actions_light: { theme: 'light', ...detailScenario },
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
