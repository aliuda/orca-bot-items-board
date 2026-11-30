// The plugin's worker. Orca keeps it running while the plugin is enabled (it owns a status bar
// item), so it polls the Orca CLI on its own and answers the panel's requests.
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import { Board, type BoardDeps } from './board'
import { createExecFileRunner, resolveCliPath, type ExecFileLike } from './orca-cli'
import './protocol'

export const COMMANDS = { refresh: 'bot-items-board.refresh', open: 'bot-items-board.open' } as const

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultDeps(orca: OrcaWorkerApi): { deps: BoardDeps; clearCliPathCache: () => void } {
  let cachedCliPath: Promise<string> | null = null
  const cliPath = (): Promise<string> => {
    if (!cachedCliPath) {
      cachedCliPath = (async () => {
        const override = await orca.settings.get('orcaCliPath')
        return resolveCliPath(typeof override === 'string' ? override : '', process.env, isExecutable, {
          platform: process.platform,
          execPath: process.execPath
        })
      })().catch((err: unknown) => {
        cachedCliPath = null
        throw err
      })
    }
    return cachedCliPath
  }
  return {
    deps: {
      runner: createExecFileRunner(execFile as unknown as ExecFileLike, cliPath),
      fetch: (url, init) => fetch(url, init),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
      newId: () => crypto.randomUUID(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
    },
    clearCliPathCache: () => {
      cachedCliPath = null
    }
  }
}

let depsOverride: Partial<BoardDeps> | null = null
let board: Board | null = null
const disposers: { dispose(): void }[] = []

/** Tests replace the CLI, network and clock before mounting the worker. */
export function setDepsForTesting(overrides: Partial<BoardDeps> | null): void {
  depsOverride = overrides
}

/** The live board, for tests that need to inspect it directly. */
export function currentBoard(): Board | null {
  return board
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const { deps, clearCliPathCache } = defaultDeps(orca)
  const live = new Board(orca, { ...deps, ...(depsOverride ?? {}) })
  board = live

  disposers.push(
    orca.panels.handle('board.snapshot', () => live.getSnapshot()),
    orca.panels.handle('board.refresh', async () => {
      await live.refresh()
      return live.snapshot()
    }),
    orca.panels.handle('board.selectBot', ({ bot }) => live.selectBot(String(bot ?? ''))),
    orca.panels.handle('board.detail', ({ number }) => live.detail(Number(number))),
    orca.panels.handle('board.action', (input) => live.action(input)),
    orca.panels.handle('board.webhook.save', ({ bot, url }) => live.saveWebhook(String(bot ?? ''), String(url ?? ''))),
    orca.commands.register(COMMANDS.refresh, async () => {
      await live.refresh()
      return live.summaryLine()
    }),
    orca.commands.register(COMMANDS.open, async () => {
      await live.refresh()
      return `${live.summaryLine()}\nThe board is the “Bot Items” tab in the right sidebar.`
    }),
    orca.settings.onDidChange(({ key }) => {
      if (key === 'orcaCliPath') clearCliPathCache()
      live.onSettingsChanged(key).catch((err: unknown) => {
        orca.log(`settings change failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    })
  )

  await live.start()
}

export function deactivate(): void {
  board?.dispose()
  board = null
  while (disposers.length) disposers.pop()?.dispose()
}
