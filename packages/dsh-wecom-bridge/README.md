# dsh-wecom-bridge 0.2.3

English | [中文](./README.zh.md)

Send requirements to DeepSeek Harness from a WeCom (企业微信) AI bot over the **WebSocket long connection**, get the final answer, decisions and files back, with one DSH Session per WeCom conversation.

No public IP, no callback URL, no AES signature handshake, and no npm dependencies: the host half uses `node:` builtins and the Node/Electron `WebSocket` global.

## What it does

- One outbound `wss://openws.work.weixin.qq.com` connection, authenticated with `aibot_subscribe`, kept alive by a 30-second `ping`, reconnected with exponential backoff (1s → 30s cap), with `msgid` deduplication and acknowledgement correlation by `req_id`.
- **Multiple sessions**: each single chat or group binds to its own DSH Session. Bindings live in `~/.dsh/dsh-wecom-bridge/state.json` and survive restarts. Work started in the GUI also delivers its result to the bound chat.
- **Quiet message flow (ack + results + decisions)**: one `收到，正在处理…` acknowledgement on the callback, then no thinking preview, no `stream` refreshes, no tool/step/todo/compaction lines. A turn produces **one** `aibot_respond_msg` markdown reply with the final assistant answer (or `aibot_send_msg` markdown when there is no callback window, e.g. GUI-started work). Only explicit decisions (`approval/asked`, `approval/decided`, `goal/change`, `plan/mode`, capped at 3 per run) and errors add messages. The acknowledgement shares the run's serial queue so replies under one `req_id` wait for their ack. This avoids WeCom's 30/min + 1000/hour budget, 10-minute stream window, ~85 intermediate-frame cap and full-content refresh semantics.
- **Approval buttons**: when a bound Session asks for tool approval, that chat first receives the full tool name and reason as markdown, then a `button_interaction` card with `允许一次` / `拒绝`. A click settles the DSH approval and updates the card with the decision. Clicks from another chat or user are ignored; if sending fails, the Session is unbound, or nobody answers before `approvalTimeoutMs`, the request is left to the normal GUI answerer.
- **Model switching from chat**: `/models` lists the available provider/model routes with the current default; `/models <n>` or `/models <provider>/<model>` switches the bound Session and remembers the choice as the default.
- **Permission presets from chat**: `/permissions` lists the DSH permission presets (a sandbox mode bundled with an approval policy) and marks the bound Session's current one; `/permissions <n>` or `/permissions <name>` switches through DSH's built-in `/permission` command, so the change stays session-local and keeps the model-visible policy notice.
- **Session maintenance from chat**: `/clear` cancels the active turn, creates a fresh Session and rebinds the chat; `/compact` runs DSH's built-in compaction on the bound Session and forwards the result.
- **In-chat choices and decisions**: `ask_user_question` prompts and plan reviews for a bound Session become WeCom button cards. Before each card, the complete context arrives as markdown: question, header, `detail` (the full plan markdown for `plan-review`), and every option with its description; the card only carries the clickable choices because WeCom truncates `main_title.desc`. Single choice picks an option, multi-select toggles options then submits, `自定义` takes the next chat message as free-text input, and plan review returns the approve label. Requests from unbound Sessions or ones that time out stay with the GUI answerer.
- **File operations**: inbound files/images/videos are downloaded, decrypted (per-file `aeskey`, AES-256-CBC, 32-byte PKCS#7), staged through `ctx.fileUploads.uploadStream` as prompt file receipts, and copied into `<cwd>/.dsh-wecom-inbox/`. `/get` reads a file from the Session's composed filesystem and uploads it back over `aibot_upload_media_init/chunk/finish` + `aibot_send_msg`. `/files`, `/read`, `/write` cover listing, reading and writing.
- **Commands**: `/new`, `/sessions`, `/use`, `/status`, `/stop`, `/progress`, `/files`, `/read`, `/write`, `/get`, `/whoami`, `/help`.

## Install

```sh
dsh plugin add dsh-wecom-bridge
```

For a local checkout:

```sh
node scripts/install.mjs --profile desktop --apply
```

Restart DSH afterwards — host-half modules and Loader rows load at start-up. Then open **Plugins → Installed → dsh-wecom-bridge**: the bundle's page carries its own configuration panel with two ways to configure the bot.

## Configure in the app

The config panel on the bundle page (`plugins.bundle.config`) has two tabs:

- **Scan QR code** — calls `GET https://work.weixin.qq.com/ai/qc/generate?source=dsh-wecom-bridge&plat=3`, draws the returned `auth_url` as a scannable QR SVG, and polls `/ai/qc/query_result?scode=...` every 3 seconds for up to 5 minutes. On `data.status === 'success'` it takes `data.bot_info.botid` and `data.bot_info.secret`, writes the BotID through `ctx.configEditor` and the Secret through `ctx.credentials`, and reconnects automatically. Buttons also open the official authorization page and copy the authorization link.
- **Enter BotID** — fields for BotID, Secret and the credential reference name. Saving writes the Secret to the credential store (never to YAML) and the BotID to the `wecom-bridge` row's config; the plugin restarts with the new Loader config. **Clear configuration** removes both; **Reconnect** forces a fresh `aibot_subscribe`.

The panel also shows connection state, the current BotID, whether a Secret is configured, the number of bound chats, and the current connection detail. Requests go to the plugin's own `/plugins/wecom-bridge/*` routes, restricted to the Web GUI's own origin:

| Route | Effect |
| --- | --- |
| `GET config` | Non-secret status (botId, secretRef, secretConfigured, connected, bindings, detail). |
| `POST config` | `{ botId?, secret?, secretRef? }` or `{ clear: true }`. |
| `GET qrcode/start` | `{ scode, authUrl, qrSvg, qrPage, expiresAt }`. |
| `GET qrcode/poll?scode=…` | `{ status: 'pending' \| 'success' \| 'expired' \| 'failed' }`. |
| `POST reconnect` | Drop the socket and subscribe again. |

The QR encoder (`lib/qr.js`) is a dependency-free QR model 2 encoder (byte mode, EC-L, versions 1–10) that returns an SVG; the generated codes were verified with an independent barcode decoder.

The Secret from the QR flow or the manual form is different from the callback-mode Token/EncodingAESKey. A manually created bot needs **API mode → long connection** enabled in the WeCom admin console.

## Configure by hand

Alternatively override the `wecom-bridge` row in the profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: wecom-bridge
      name: dsh-wecom-bridge
      config:
        botId: 'BOT_ID'
        secretRef: WECOM_BOT_SECRET
```

The Secret is read from the credential seam (which also sees the process environment and `.env` files), so `WECOM_BOT_SECRET=xxx` in the environment is enough. `botId` can also come from `WECOM_BOT_ID`. Alternatively set `secret: '...'` inline in the config. The secret is re-read on every reconnect, so rotating it needs no restart.

| Field | Default | Meaning |
| --- | --- | --- |
| `botId` | `''` | BotID; falls back to `WECOM_BOT_ID`. |
| `secret` | unset | Inline long-connection secret (prefer `secretRef`). |
| `secretRef` | `WECOM_BOT_SECRET` | Credential reference / environment variable name. |
| `qrSource` | `dsh-wecom-bridge` | `source` query value for the QR onboarding endpoints. |
| `wsUrl` | `wss://openws.work.weixin.qq.com` | Override for private deployments. |
| `heartbeatMs` | `30000` | `ping` interval; two unanswered pings reconnect. |
| `approvalTimeoutMs` | `300000` | How long to wait for an approval card click before leaving the decision to the GUI (minimum `1000`). |
| `questionTimeoutMs` | `300000` | How long to wait for a question card answer before leaving it to the GUI (minimum `1000`). |
| `defaultCwd` | `''` | Working directory for newly created Sessions. |
| `progress` | `true` | Global switch for result/decision pushes; `/progress off` overrides per chat. |
| `ackText` | `收到，正在处理…` | Acknowledgement sent when a requirement is accepted; always sent, even with `progress: false`. |
| `maxFileBytes` | `20971520` | Ceiling for inbound downloads and `/get` uploads. |
| `saveInboundFiles` | `true` | Also copy inbound media into the Session directory. |
| `allowedUserIds` | `[]` | Optional userid allowlist; empty allows everyone. |
| `stateFile` | `~/.dsh/dsh-wecom-bridge/state.json` | Durable chat → Session routing table. |
| `welcomeText` | built-in | Text sent on the `enter_chat` event. |

## Usage

Send any text, file, image or mixed message to the bot and it becomes a `sessionController.prompt` on the chat's Session. The first message creates and binds a Session. Group chats are keyed by `chatid`, single chats by `from.userid`, so a conversation keeps its context.

| Command | Effect |
| --- | --- |
| `/new [目录]` | Create and bind a fresh DSH Session, optionally in a directory. |
| `/clear` | Cancel the active turn and bind a fresh DSH Session; the old Session is kept but unbound. |
| `/compact` | Compact the bound Session's history through DSH's built-in command. |
| `/sessions` | List visible Sessions by **display title** (read through `sessionQuery.readTitleSnapshots`, with live-session and projection fallbacks), plus short id, chat binding and running state. |
| `/use <编号\|ID>` | Point this chat at another Session. |
| `/models [编号\|provider/model]` | List available models or switch the bound Session's model. |
| `/permissions [编号\|名称]` | List the permission presets (sandbox + approval) or switch the bound Session's preset. |
| `/status` | Connection state, bound Session, agent state, cwd, binding count. |
| `/stop` | Cancel the active turn of the bound Session. |
| `/progress on\|off` | Toggle result/decision pushes for this chat (tools and thinking are never pushed). |
| `/files [路径]` | List a directory through `ctx.fs`. |
| `/read <路径>` | Read a text file. |
| `/write <路径> <内容>` | Write a text file. |
| `/get <路径>` | Upload that file and send it back as a WeCom file message. |
| `/whoami` | Show chatid / userid / chat_type for allowlist setup. |
| `/help` | Grouped markdown list of every command (会话 / 文件 / 其他). |

When DSH asks for approval in a bound Session, a button card appears in that chat. Tap `允许一次` to approve that one tool call, or `拒绝` to reject it; the card then shows the result. The buttons only work in the chat bound to that Session and expire after `approvalTimeoutMs`.

When the agent asks a question or submits a plan for review, the chat also receives a button card. Pick an option (or several, then `提交`), tap `自定义` and send a text message for free-form input, or `跳过` to leave it blank. Plan review uses the same options and returns the approve label when chosen. Unanswered cards expire after `questionTimeoutMs` and the GUI answerer takes over.

## How it is wired

```
WeCom  ⇄  wss://openws.work.weixin.qq.com  ⇄  lib/wecom.js      (frames, heartbeat, acks, media upload)
                                            ⇄  lib/store.js      (chat → sessionId routing table)
                                            ⇄  lib/bridge.js     (commands, prompts, results/decisions, files)
                                            ⇄  lib/config-api.js (config routes, QR onboarding, credential saves)
                                            ⇄  lib/qr.js         (dependency-free QR SVG encoder)
                                            ⇄  lib/index.js      (apply: ctx.effect, ctx.on('session/event'))
                                            ⇄  lib/client.js     (browser config page in plugins.bundle.config)
                                            ⇄  ctx.sessionController / fileUploads / fs / workingDirectory
```

`dsh.bundle.patch.yml` inserts one Host row (`wecom-bridge`); `dsh.client` adds the browser half. The Host plugin declares `inject` for `sessionController`, `fileUploads`, `fs`, `sessions` and `workingDirectory`, so it stays inactive in a composition without them. The config route is installed through a separate optional `ctx.inject(['webServer'], …)` effect, so headless compositions still work. All other resources are owned by one `ctx.effect`: unload aborts in-flight work, closes the socket, and removes the event listeners.

Results read durable Session events (`ctx.on('session/event')`) rather than polling `agent/status`, so they work for cold, resumed, GUI-started and long-running Sessions. Only `assistant/message`, `turn/end` and the four decision event types are admitted; everything else is dropped on the Host side. Errors outside a durable turn position arrive on `api-session/error`.

## Transport and diagnostics

The client uses the `ws` package resolved from the DSH installation (or the profile's `node_modules`), **not** Node/Electron's built-in `WebSocket`: undici's client cannot complete the handshake with `wss://openws.work.weixin.qq.com` and the gateway closes it with code 1006, while `ws` authenticates with `errcode: 0`. `GET config` reports `transport`, `opens`, `closes`, `lastFrame`, `lastError`, `subscribeAck` and the last 20 log lines; the same lines are appended to `~/.dsh/dsh-wecom-bridge/bridge.log`. `/status` and the config panel show the connection detail.

## Protocol notes

- A bot keeps only **one** active long connection; `disconnected_event` means another client took it over, so the bridge backs off by the maximum delay before retrying.
- Replies reuse the callback's `req_id`, proactive sends mint their own, and all sends for one chat are serialized behind each acknowledgement (the SDK's per-`req_id` rule).
- `stream` refreshes carry **full** content (not deltas), must `finish=true` within 10 minutes (846608/846604 afterwards), cap at 20480 UTF-8 bytes, and the SDK queues ~100 frames per `req_id` (community implementations cap intermediates at 85). Sending the model's thinking and tool calls as refreshes floods the UI and dies on long turns, so the bridge does **not** use `stream`: one ordinary markdown reply within the 24-hour callback window, or a proactive markdown push when that window is gone. Bodies are still capped at 20480 bytes.
- Upload chunks are 512 KiB raw (base64 on the wire), at most 100 chunks; `media_id` is valid for 3 days. WeCom limits a conversation to 30 messages/minute and 1000/hour, and proactive pushes require the user to have messaged the bot in that conversation first.
- `aibot_send_msg` supports `markdown`, `template_card`, `file`, `image`, `voice`, `video`; this bridge uses `markdown` and `file`.

References: [long connection](https://developer.work.weixin.qq.com/document/path/101463), [reply](https://developer.work.weixin.qq.com/document/path/101836), [proactive push](https://developer.work.weixin.qq.com/document/path/101837), [media upload](https://developer.work.weixin.qq.com/document/path/101838), [official Node SDK](https://github.com/WecomTeam/aibot-node-sdk).

## Troubleshooting

**Nothing connects.** Check `botId` and the Secret; `/status` and the config panel report `botId missing` / `secret missing`. `GET config` → `transport` must be `ws`; `builtin` means `ws` could not be resolved and the handshake will fail with 1006. Check `lastError`, `subscribeAck` and `diagnostics` (`~/.dsh/dsh-wecom-bridge/bridge.log` holds the same history). The plugin logs to the Harness logger under `wecom-bridge`.

**The QR code never completes.** The `generate` / `query_result` endpoints back the WeCom admin console rather than a public API, and sessions expire after a few minutes. Get a new QR code, or enter the BotID and Secret manually. The config panel also exposes the authorization page and link as fallbacks.

**Replies arrive but proactive pushes do not.** WeCom requires a prior user message in that conversation; send one first. Also check the 30/min, 1000/hour limit.

**Files are not attached to the prompt.** The download URL is short-lived; inbound media is fetched immediately on callback. Encrypted media uses the per-message `aeskey`, not a global EncodingAESKey.

**Bindings look wrong.** Delete `~/.dsh/dsh-wecom-bridge/state.json` (or `stateFile`) and send a message again; each chat then binds to a new Session, or use `/use` to reattach.

## License

MIT.
