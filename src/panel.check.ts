// `orca plugin check` renders the panel once per scenario. Requests are stubbed with made-up
// fixtures so check never shows (or depends on) the real bots on this computer.
import { defineCheck } from 'orca/testing'
import { BOT, sampleDetail, sampleSnapshot, T0 } from './fixtures'

const unconfigured = sampleSnapshot({ actionWebhookConfigured: false, actionWebhookPreview: null })

export default defineCheck({
  open_with_needs_you: {
    requests: { 'board.snapshot': () => sampleSnapshot() }
  },
  detail_and_actions: {
    persisted: { plugin: { expanded: 6 } },
    requests: {
      'board.snapshot': () =>
        sampleSnapshot({
          pending: [
            {
              actionId: 'act_demo',
              bot: BOT,
              itemNumber: 7,
              action: 'comment',
              summary: 'Comment “Looks good”',
              sentAt: T0 - 4_000,
              baseVersion: 3,
              baseLastEventId: 'e70'
            }
          ]
        }),
      'board.detail': ({ number }) => sampleDetail(number)
    }
  },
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
