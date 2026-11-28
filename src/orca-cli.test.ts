import { assert, test } from 'orca/testing'
import { tmpdir } from 'node:os'
import {
  boardRoute,
  BOT,
  envelope,
  errorEnvelope,
  fakeRunner,
  rawBots,
  rawItem,
  rawItemList,
  rawItems,
  rawShow
} from './fixtures'
import {
  createExecFileRunner,
  listBots,
  listItems,
  MAC_APP_CLI_PATH,
  OrcaCliError,
  parseItem,
  resolveCliPath,
  runJson,
  showItem,
  type ExecFileLike
} from './orca-cli'

test('parses bot list', async () => {
  const runner = fakeRunner(() => envelope(rawBots(['Atlas', 'Nova'])))
  const bots = await listBots(runner)
  assert.deepEqual(bots, [
    { name: 'Atlas', agent: 'claude', paused: false },
    { name: 'Nova', agent: 'claude', paused: false }
  ])
  assert.deepEqual(runner.calls[0], ['bot', 'list', '--json'])
})

test('parses one page of items with counts, workers and decisions', async () => {
  const runner = fakeRunner(boardRoute(() => rawItems()))
  const list = await listItems(runner, BOT)
  assert.equal(list.items.length, 6)
  assert.equal(list.truncated, false)
  assert.deepEqual(list.counts, {
    needs_you: 1,
    in_progress: 1,
    waiting: 1,
    planned: 1,
    done: 1,
    canceled: 1,
    open: 4,
    closed: 2
  })
  const six = list.items.find((i) => i.number === 6)!
  assert.equal(six.status, 'needs_you')
  assert.equal(six.version, 14)
  assert.equal(six.question?.decisions[0]?.replies.length, 2)
  assert.equal(six.question?.decisions[0]?.replies[0]?.recommended, true)
  assert.deepEqual(
    six.workers.map((w) => w.state),
    ['failed']
  )
  const seven = list.items.find((i) => i.number === 7)!
  assert.equal(seven.question, null)
  assert.deepEqual(
    seven.workers.map((w) => w.state),
    ['working', 'completed']
  )
  assert.deepEqual(runner.calls[0], ['bot', 'item', 'list', '--bot', BOT, '--all', '--limit', '100', '--json'])
})

test('follows nextCursor across pages and de-duplicates rows', async () => {
  const all = rawItems()
  const pages: Record<string, { items: Record<string, unknown>[]; next?: string }> = {
    first: { items: all.slice(0, 2), next: 'c1' },
    c1: { items: all.slice(1, 4), next: 'c2' },
    c2: { items: all.slice(4) }
  }
  const runner = fakeRunner((args) => {
    const i = args.indexOf('--cursor')
    const page = pages[i >= 0 ? args[i + 1]! : 'first']!
    const result = rawItemList(page.items, page.next) as Record<string, unknown>
    // Counts arrive with every page; only the first page's are used.
    result.counts = { needs_you: 1, in_progress: 1, waiting: 1, planned: 1, done: 1, canceled: 1 }
    return envelope(result)
  })
  const list = await listItems(runner, BOT, { pageLimit: 2 })
  assert.equal(runner.calls.length, 3)
  assert.deepEqual(runner.calls[1]?.slice(-3), ['--cursor', 'c1', '--json'])
  assert.deepEqual(
    list.items.map((i) => i.number),
    [7, 6, 5, 4, 3, 2]
  )
  assert.equal(list.counts.open, 4)
  assert.equal(list.truncated, false)
})

test('stops at the page cap and reports truncation', async () => {
  let n = 0
  const runner = fakeRunner(() => {
    n += 1
    return envelope(rawItemList([rawItem({ number: n, status: 'done' })], `cursor-${n}`))
  })
  const list = await listItems(runner, BOT, { maxPages: 3 })
  assert.equal(runner.calls.length, 3)
  assert.equal(list.items.length, 3)
  assert.equal(list.truncated, true)
})

test('surfaces CLI error envelopes, bad exits and spawn failures as OrcaCliError', async () => {
  await assert.rejects(
    runJson(
      fakeRunner(() => ({ stdout: errorEnvelope('not_found', 'No bot named Zed'), stderr: '', exitCode: 1 })),
      ['bot', 'item', 'list']
    ),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'not_found' && /No bot named Zed/.test(err.message)
  )
  await assert.rejects(
    runJson(
      fakeRunner(() => ({ stdout: '', stderr: 'boom: runtime unavailable\nstack', exitCode: 3 })),
      ['bot', 'list']
    ),
    (err: unknown) =>
      err instanceof OrcaCliError && err.code === 'cli_error' && err.message.endsWith('boom: runtime unavailable')
  )
  await assert.rejects(
    runJson(
      fakeRunner(() => ({ stdout: '', stderr: '', exitCode: null, spawnError: 'timed out after 20s' })),
      ['bot', 'list']
    ),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'spawn_failed' && /timed out/.test(err.message)
  )
  await assert.rejects(
    runJson(
      fakeRunner(() => 'not json at all'),
      ['bot', 'list']
    ),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'bad_output'
  )
})

test('skips unusable rows and keeps going', () => {
  assert.equal(parseItem({ number: 'x', status: 'done' }), null)
  assert.equal(parseItem({ number: 3, status: 'mystery' }), null)
  assert.equal(parseItem(null), null)
  const hyphen = parseItem(rawItem({ number: 9, status: 'needs-you' }))
  assert.equal(hyphen?.status, 'needs_you')
})

test('parses item detail with readable events', async () => {
  const raw = rawItems().find((i) => i.number === 6)!
  const runner = fakeRunner(() => envelope(rawShow(raw)))
  const detail = await showItem(runner, 6)
  assert.deepEqual(runner.calls[0], ['bot', 'item', 'show', '6', '--json'])
  assert.equal(detail.description, '## Plan\nRun the migration in two phases.')
  assert.equal(detail.doneMeans, 'Migration applied in production with zero downtime')
  assert.equal(detail.links.length, 1)
  assert.deepEqual(
    detail.events.map((e) => [e.kind, e.actor, e.text]),
    [
      ['made', 'Bot', 'Created “Database migration rollout”'],
      ['linked', 'Bot', 'Linked dispatch:ctx_b1'],
      ['commented', 'You', 'Please double-check the rollback plan.'],
      ['status', 'Bot', 'In progress → Needs you']
    ]
  )
  // Structured fields for the panel's timeline, next to the display text.
  assert.deepEqual(detail.events[1]?.links, ['dispatch:ctx_b1'])
  const status = detail.events[3]
  assert.deepEqual([status?.from, status?.to, status?.note], ['in_progress', 'needs_you', null])
  assert.equal(detail.events[2]?.from, undefined)
  await assert.rejects(
    showItem(runner, 0),
    (err: unknown) => err instanceof OrcaCliError && err.code === 'invalid_input'
  )
})

test('CLI overrides take priority on every platform without probing the filesystem', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const unexpectedProbe = async (): Promise<boolean> => { throw new Error('override must not probe') }
    const context = { platform, execPath: '' }
    assert.equal(await resolveCliPath(' /opt/orca ', { ORCA_CLI_COMMAND: '/env/orca' }, unexpectedProbe, context), '/opt/orca')
    assert.equal(await resolveCliPath('  ', { ORCA_CLI_COMMAND: ' /env/orca ' }, unexpectedProbe, context), '/env/orca')
  }
})

test('resolves Windows bundled CLI relative to the Electron executable before standard installs', async () => {
  const expected = String.raw`C:\Users\MSI\AppData\Local\Programs\orca\resources\bin\orca.exe`
  const probed: string[] = []
  const actual = await resolveCliPath('', { LOCALAPPDATA: String.raw`D:\Other` }, async (path) => {
    probed.push(path)
    return path === expected
  }, { platform: 'win32', execPath: String.raw`C:\Users\MSI\AppData\Local\Programs\orca\Orca.exe` })
  assert.equal(actual, expected)
  assert.deepEqual(probed, [expected])
})

test('resolves Windows CLI when the worker executable is nested inside resources', async () => {
  const expected = String.raw`C:\Orca\resources\bin\orca.exe`
  for (const execPath of [String.raw`C:\Orca\resources\node.exe`, String.raw`C:\Orca\resources\node\node.exe`]) {
    assert.equal(await resolveCliPath('', {}, async (path) => path === expected, { platform: 'win32', execPath }), expected)
  }
})

test('resolves Windows per-user install from standalone Node before per-machine install', async () => {
  const expected = String.raw`C:\Users\MSI\AppData\Local\Programs\orca\resources\bin\orca.exe`
  const machine = String.raw`C:\Program Files\orca\resources\bin\orca.exe`
  assert.equal(await resolveCliPath('', {
    LOCALAPPDATA: String.raw`C:\Users\MSI\AppData\Local`,
    ProgramFiles: String.raw`C:\Program Files`
  }, async (path) => path === expected || path === machine, {
    platform: 'win32', execPath: String.raw`C:\Program Files\nodejs\node.exe`
  }), expected)
})

test('resolves Windows per-machine install when relative and per-user paths are missing', async () => {
  const expected = String.raw`C:\Program Files\orca\resources\bin\orca.exe`
  assert.equal(await resolveCliPath('', {
    LOCALAPPDATA: String.raw`C:\Users\MSI\AppData\Local`,
    ProgramFiles: String.raw`C:\Program Files`
  }, async (path) => path === expected, {
    platform: 'win32', execPath: String.raw`C:\Program Files\nodejs\node.exe`
  }), expected)
})

test('Windows PATH prefers a bundled CLI over an earlier GUI or standalone executable', async () => {
  const expected = String.raw`D:\Apps\Orca\resources\bin\orca.exe`
  assert.equal(await resolveCliPath('', {
    PATH: String.raw`C:\Orca;C:\tools;"D:\Apps\Orca\resources\bin"`
  }, async () => true, { platform: 'win32', execPath: '' }), expected)
})

test('Windows Path fallback skips the GUI executable, empty entries and relative entries', async () => {
  const expected = String.raw`D:\tools\orca.exe`
  const probed: string[] = []
  assert.equal(await resolveCliPath('', { Path: String.raw`;.;relative;C:\Orca;D:\tools` }, async (path) => {
    probed.push(path)
    return path === String.raw`C:\Orca\orca.exe` || path === expected
  }, { platform: 'win32', execPath: String.raw`C:\Orca\Orca.exe` }), expected)
  assert.equal(probed.includes(String.raw`C:\Orca\orca.exe`), false)
  assert.equal(probed.includes(String.raw`relative\orca.exe`), false)
})

test('Windows PATH skips an app directory with a sibling bundled CLI', async () => {
  const expected = String.raw`D:\tools\orca.exe`
  const gui = String.raw`C:\Orca\orca.exe`
  assert.equal(await resolveCliPath('', { PATH: String.raw`C:\Orca;D:\tools` }, async (path) =>
    [gui, String.raw`C:\Orca\resources\bin\orca.exe`, expected].includes(path),
  { platform: 'win32', execPath: '' }), expected)
})

test('resolves macOS bundle-relative CLI before the standard application install', async () => {
  const expected = '/Users/me/Apps/Orca.app/Contents/Resources/bin/orca'
  assert.equal(await resolveCliPath('', {}, async () => true, {
    platform: 'darwin', execPath: '/Users/me/Apps/Orca.app/Contents/MacOS/Orca'
  }), expected)
})

test('resolves standard macOS CLI when the relative bundle is missing', async () => {
  assert.equal(await resolveCliPath('', {}, async (path) => path === MAC_APP_CLI_PATH, {
    platform: 'darwin', execPath: '/Other/Orca.app/Contents/MacOS/Orca'
  }), MAC_APP_CLI_PATH)
})

test('resolves Linux executable-relative CLI', async () => {
  const expected = '/opt/Orca/resources/bin/orca'
  assert.equal(await resolveCliPath('', {}, async (path) => path === expected, {
    platform: 'linux', execPath: '/opt/Orca/orca'
  }), expected)
})

test('falls back to bare orca only after platform candidates fail', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(await resolveCliPath(' ', { ORCA_CLI_COMMAND: ' ' }, async () => false, {
      platform, execPath: ''
    }), 'orca')
  }
})

test('keeps the existing three-argument resolveCliPath API', async () => {
  const yes = async () => true
  const no = async () => false
  assert.equal(await resolveCliPath(' /opt/orca ', { ORCA_CLI_COMMAND: '/env/orca' }, yes), '/opt/orca')
  assert.equal(await resolveCliPath('', { ORCA_CLI_COMMAND: '/env/orca' }, yes), '/env/orca')
  assert.equal(await resolveCliPath('', {}, no), 'orca')
})

test('execFile runner strips Electron Node mode, preserves env and uses a safe cwd', async () => {
  const previous = process.env.ELECTRON_RUN_AS_NODE
  try {
    process.env.ELECTRON_RUN_AS_NODE = '1'
    const expectedEnv = { ...process.env }
    delete expectedEnv.ELECTRON_RUN_AS_NODE
    const execFile: ExecFileLike = (_file, _args, options, callback) => {
      assert.equal(Object.prototype.hasOwnProperty.call(options.env, 'ELECTRON_RUN_AS_NODE'), false)
      assert.deepEqual(options.env, expectedEnv)
      assert.equal(options.cwd, tmpdir())
      assert.equal(options.windowsHide, true)
      assert.equal(options.encoding, 'utf8')
      assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
      callback(null, 'ok', '')
    }
    assert.equal((await createExecFileRunner(execFile, async () => 'orca')(['bot', 'list'])).exitCode, 0)
  } finally {
    if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = previous
  }
})

test('execFile runner passes argv without a shell and bounds time and output', async () => {
  const seen: { file: string; args: readonly string[]; timeout: number; maxBuffer: number }[] = []
  let behaviour: 'ok' | 'exit' | 'killed' | 'enoent' = 'ok'
  const execFile: ExecFileLike = (file, args, options, callback) => {
    seen.push({ file, args, timeout: options.timeout, maxBuffer: options.maxBuffer })
    if (behaviour === 'ok') callback(null, envelope(rawBots()), '')
    else if (behaviour === 'exit')
      callback(Object.assign(new Error('Command failed'), { code: 2 }), errorEnvelope('nope', 'bad'), '')
    else if (behaviour === 'killed') callback(Object.assign(new Error('killed'), { killed: true, code: null }), '', '')
    else callback(Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' }), '', '')
    return undefined
  }
  const runner = createExecFileRunner(execFile, async () => '/bin/orca-test', { timeoutMs: 5_000, maxBuffer: 1024 })
  const evil = 'Atlas; rm -rf ~'
  await runner(['bot', 'item', 'list', '--bot', evil])
  assert.deepEqual(seen[0], {
    file: '/bin/orca-test',
    args: ['bot', 'item', 'list', '--bot', evil],
    timeout: 5_000,
    maxBuffer: 1024
  })

  behaviour = 'exit'
  assert.equal((await runner(['x'])).exitCode, 2)
  behaviour = 'killed'
  assert.equal((await runner(['x'])).spawnError, 'timed out after 5s')
  behaviour = 'enoent'
  assert.match((await runner(['x'])).spawnError ?? '', /not found at "\/bin\/orca-test"/)
})
