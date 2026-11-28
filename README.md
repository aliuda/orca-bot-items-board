# Bot Items Board

A right-sidebar workbench for your Orca bots' **Items**. It shows what is still open (Needs you, In
progress, Waiting, Planned) and what is closed (Done, Canceled). You can open any Item's details
and act on it without leaving the panel: answer a decision with one press, mark it done, cancel it
with a reason, comment, or reopen it. A status bar item (`Items: 1 needs you · 1 active`) keeps the
counts visible, and a desktop notification tells you when a new question needs you.

![Bot Items Board panel](docs/screenshot-board.png)

- **Zero runtime dependencies.** The worker is plain TypeScript that Orca transpiles. There is no
  `node_modules/` and no build step.
- **Read path:** the worker runs the `orca` CLI with `execFile`, never a shell, with bounded time
  and output: `orca bot list --json`, `orca bot item list --bot <name> --all --limit 100 --json`
  (following `--cursor`, capped at 10 pages), and `orca bot item show <n> --json`.
- **Write path:** actions go to the bot's own `webhook.call` automation, so the bot does the work
  with its own `orca bot item` commands. The webhook URL is kept in the plugin's encrypted secrets
  (`secrets:own`). It is never logged or shown again; the panel only ever sees its origin.

## Quick install

**Needs Orca 1.4.248 or later.**

1. **Install.** Run this in a terminal on the Orca host:

   ```sh
   orca plugin install aliuda/orca-bot-items-board --json
   ```

   The first run stops with `approval_required` (exit 3) and lists what the plugin asks for: it
   runs as a trusted worker and gets settings, secrets, storage and notifications for its own data
   only. If that looks right, re-run the `--approve <fingerprint>` command it prints. Orca
   installs the newest `vX.Y.Z` tag.
2. **Read-only mode works at once.** Open the **Bot Items** tab (layers icon) in the right sidebar.
   It lists your bots' Items, their details and the counts in the status bar. You don't need
   any setup for this.
3. **Turn on actions (optional, 2 steps, once per bot).** In the panel, open **Action Webhook**:
   1. Copy the `orca automations create --bot <bot> --name "Bot Items Board Actions" --on "webhook.call …"`
      command the panel generates for the selected bot and run it once in a terminal.
   2. On the new automation's card in Orca, press **Copy URL**, paste the URL into the panel and
      press **Save webhook**.

   Answer, Done, Cancel, Comment and Reopen are now enabled for that bot. The URL is stored
   encrypted and never shown again.

### 快速安装（中文）

1. 终端运行 `orca plugin install aliuda/orca-bot-items-board --json`；首次会返回 `approval_required`，核对权限后执行它输出的 `--approve <fingerprint>` 命令完成安装。
2. 打开右侧边栏 **Bot Items** 标签：只读模式立即可用，可查看各 Bot 的 Items、详情和状态栏计数。
3. 开启操作（可选，每个 Bot 一次）：在面板中展开 **Action Webhook**，① 复制面板生成的
   `orca automations create …` 命令到终端运行；② 在新建的自动化卡片上点 **Copy URL**，粘贴到面板并保存。

### Load from a local checkout (development)

```sh
git clone https://github.com/aliuda/orca-bot-items-board
orca plugin dev load ./orca-bot-items-board --json
```

## Settings

| Key                | Default | Meaning                                                                                  |
| ------------------ | ------- | ---------------------------------------------------------------------------------------- |
| `defaultBot`       | `""`    | Bot shown first; empty means the first bot from `orca bot list`.                         |
| `pollIntervalSec`  | `15`    | Background refresh interval, 5–300 s. After an action the item is re-checked at 2/5/10/20 s. |
| `orcaCliPath`      | `""`    | CLI override; empty uses `ORCA_CLI_COMMAND`, then macOS/Windows/Linux app bundle detection, then `orca`. |
| `notifyOnNeedsYou` | `true`  | Desktop notification when a new Needs you question appears.                              |

CLI detection checks the bundle relative to the worker's executable first. Windows also
checks the standard per-user and per-machine installs, then explicit `orca.exe` paths on
`PATH` (preferring `resources\bin` and skipping the app's GUI executable). macOS also checks
`/Applications/Orca.app`. CLI subprocesses use the system temporary directory and do not
inherit `ELECTRON_RUN_AS_NODE`.

## Webhook payload

```json
{
  "source": "orca-bot-items-board",
  "action_id": "act_<uuid>",
  "bot": "<bot>",
  "action": "answer_decision | done | cancel | comment | reopen",
  "item_number": 6,
  "item_uid": "…",
  "expected_version": 14,
  "decision_question": "…",
  "selected_option": "…",
  "reply_text": "…",
  "note": "…",
  "reason": "…",
  "text": "…",
  "requested_at": "<ISO time>"
}
```

Fields that do not apply to an action are `null`. Delivery retries network errors, `408`, `429`
and `5xx` (three attempts at 0 ms, 600 ms and 1800 ms, all with the same `action_id`) and fails
fast on other `4xx`. URLs are redacted from every error.

After a successful send the item shows **Pending bot update…** until its `version` or
`lastEventId` moves, or until two minutes pass. Then the panel tells you to check the bot's chat.

## Develop

```sh
npx -y --package=typescript@5.9.3 tsc -p .
orca plugin validate . --json
orca plugin check . --json     # scenarios in src/panel.check.ts
orca plugin test . --json      # src/*.test.ts(x)
orca plugin inspect . --json
```

Layout: `src/worker.ts` (entry and commands), `src/board.ts` (state, polling, pending actions,
status bar, notifications), `src/orca-cli.ts` (CLI runner and parsers), `src/action-dispatcher.ts`
(payload, validation, retry, redaction, secret store), `src/items.ts` (filters, search, labels,
setup command), `src/panel.tsx` (the panel), `src/fixtures.ts` (made-up test data).

## Limits

- Orca has no host API that lets a plugin reveal its own sidebar panel. **Bot Items: Open Board**
  and the status bar item refresh the data and point you to the Bot Items tab.
- A bot records owner replies sent from the panel through its own `orca bot item comment`, so they
  show as the bot's comments quoting your instruction, not as owner comments.
