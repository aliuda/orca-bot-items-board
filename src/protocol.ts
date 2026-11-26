// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { ActionRequest, ActionResult, ItemDetail, Snapshot, WebhookSaveResult } from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** The worker's current view; starts a fetch when it has none yet. */
    'board.snapshot': { input: Record<string, never>; output: Snapshot }
    /** Re-reads bots and items from the Orca CLI now. */
    'board.refresh': { input: Record<string, never>; output: Snapshot }
    /** Switches the board to another bot and re-reads it. */
    'board.selectBot': { input: { bot: string }; output: Snapshot }
    /** Full item detail: description, done-means, links and recent events. */
    'board.detail': { input: { number: number }; output: ItemDetail }
    /** Sends an owner action to the bot's Action Webhook. */
    'board.action': { input: ActionRequest; output: ActionResult }
    /** Stores (or with an empty url, removes) a bot's Action Webhook URL in secrets. */
    'board.webhook.save': { input: { bot: string; url: string }; output: WebhookSaveResult }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel whenever the snapshot changes. */
    'board.updated': Snapshot
  }
}
