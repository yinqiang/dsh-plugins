# dsh-wecom-bridge 0.2.3

[English](./README.md) | 中文

用企业微信智能机器人的 **WebSocket 长连接** 给 DeepSeek Harness 发需求，机器人只回最终结果、必要决策与文件；每个企微会话对应一个独立的 DSH Session。

不需要公网 IP、回调地址、签名与 AES 回调加解密，也没有任何 npm 运行时依赖：Host 半边只用 `node:` 内置模块和 DSH 自带的 `ws`。

## 能力

- 一条出站长连接 `wss://openws.work.weixin.qq.com`，用 `aibot_subscribe` 鉴权，30 秒 `ping` 保活，指数退避重连（1s → 30s 上限），`msgid` 去重，按 `req_id` 关联命令回执。
- **多 session**：单聊/群聊各自绑定一个 DSH Session，绑定关系存在 `~/.dsh/dsh-wecom-bridge/state.json`，重启不丢；从 GUI 里发起的工作也会把结果送到绑定的会话。
- **安静的消息流（确认 + 结果 + 决策）**：收到需求先回一条 `收到，正在处理…` 确认，之后不发思考预览、不用 `stream` 刷新、不推工具/步骤/todo/压缩等流程信息。一轮只产生**一条** `aibot_respond_msg` markdown 回复（最终回答）；没有回调窗口时（例如 GUI 发起）改用 `aibot_send_msg` markdown 主动推送。只有明确的决策事件（`approval/asked`、`approval/decided`、`goal/change`、`plan/mode`，每轮最多 3 条）和报错会额外发消息。确认与结果共用同一串行队列，保证同一 `req_id` 的回复逐条等回执。这样避开企微 30 条/分钟、1000 条/小时的频率限制，以及 10 分钟流式窗口、约 85 个中间帧上限、content 全量刷新等约束。
- **审批按钮**：绑定会话里 DSH 请求工具审批时，先用 markdown 把完整工具名与审批理由发到该会话，再发带 `允许一次` / `拒绝` 的 `button_interaction` 卡片；点击后完成 DSH 审批并更新卡片结果。其他会话或用户点击会被忽略；发送失败、会话未绑定或超过 `approvalTimeoutMs` 无人点击时，审批交回 GUI 处理。
- **聊天内切换模型**：`/models` 列出可用的 provider/model 与当前默认；`/models <编号>` 或 `/models <provider>/<model>` 切换绑定会话的模型，并记住为默认。
- **聊天内切换权限**：`/permissions` 列出 DSH 的权限预设（沙箱模式 + 审批策略）并标出绑定会话的当前值；`/permissions <编号>` 或 `/permissions <名称>` 通过 DSH 内置 `/permission` 命令切换，改动只作用于当前会话，并保留模型可见的策略变更通知。
- **聊天内维护会话**：`/clear` 取消当前轮次、新建 Session 并重新绑定聊天；`/compact` 调用 DSH 内置压缩并回传结果。
- **聊天内选择与决策**：绑定会话里的 `ask_user_question` 提问和计划审阅会变成企微按钮卡片。每张卡片前先用 markdown 发完整上下文：问题、标题、`detail`（计划审阅时是完整计划 markdown）以及每个选项和描述；卡片只放可点的选项，因为企微会截断 `main_title.desc`。单选题直接点选项，多选题点多个选项后「提交」，点「自定义」后下一条文字作为自由输入，计划审阅点批准选项即返回批准。未绑定会话或超时的问题仍交回 GUI 处理。
- **文件操作**：收到的文件/图片/视频下载后按每条消息独立的 `aeskey` 解密（AES-256-CBC、32 字节 PKCS#7），通过 `ctx.fileUploads.uploadStream` 变成会话文件附件，同时复制到 `<cwd>/.dsh-wecom-inbox/`。`/get` 从会话的组合文件系统读文件，经 `aibot_upload_media_init/chunk/finish` 上传后发回企微；`/files`、`/read`、`/write` 负责列目录、读、写。
- **命令**：`/new`、`/sessions`、`/use`、`/status`、`/stop`、`/progress`、`/files`、`/read`、`/write`、`/get`、`/whoami`、`/help`。

## 安装

```sh
dsh plugin add dsh-wecom-bridge
```

本地仓库：

```sh
node scripts/install.mjs --profile desktop --apply
```

装完重启 DSH（Host 模块与 Loader 行只在启动时加载）。然后打开 **插件 → 已安装 → dsh-wecom-bridge**：插件页上自带配置面板，两种方式配机器人。

## 在应用内配置

插件页的配置面板（`plugins.bundle.config`）有两个标签页：

- **扫码配置** — 调 `GET https://work.weixin.qq.com/ai/qc/generate?source=dsh-wecom-bridge&plat=3`，把返回的 `auth_url` 画成可扫的二维码 SVG，每 3 秒轮询 `/ai/qc/query_result?scode=...`，最长 5 分钟。`data.status === 'success'` 时取 `data.bot_info.botid` 和 `data.bot_info.secret`，BotID 通过 `ctx.configEditor` 写入、Secret 通过 `ctx.credentials` 写入，并自动重连。另有「打开授权页」「复制授权链接」按钮兜底。
- **手动填写 BotID** — BotID、Secret、凭据名字段。保存时 Secret 进凭据库（绝不写进 YAML），BotID 写进 `wecom-bridge` 行的 config，插件按新 Loader 配置重启。「清除配置」删除两者，「重新连接」强制重新 `aibot_subscribe`。

面板同时显示连接状态、当前 BotID、Secret 是否已配置、绑定会话数和连接详情。请求走插件自己的 `/plugins/wecom-bridge/*` 路由，仅限 Web GUI 同源：

| 路由 | 作用 |
| --- | --- |
| `GET config` | 不含 Secret 的状态（botId、secretRef、secretConfigured、connected、bindings、detail）。 |
| `POST config` | `{ botId?, secret?, secretRef? }` 或 `{ clear: true }`。 |
| `GET qrcode/start` | `{ scode, authUrl, qrSvg, qrPage, expiresAt }`。 |
| `GET qrcode/poll?scode=…` | `{ status: 'pending' \| 'success' \| 'expired' \| 'failed' }`。 |
| `POST reconnect` | 断开并重新订阅。 |

二维码生成器（`lib/qr.js`）是零依赖的 QR model 2 编码器（byte 模式、EC-L、版本 1–10），输出 SVG；生成的码已用独立条码解码器验证过。

扫码或手填拿到的 Secret 与回调模式的 Token/EncodingAESKey 不是一套。手动创建的机器人还需要在企微管理后台开启 **API 模式 → 长连接**。

## 手动改配置文件配置

也可以在 profile 的 `cordis.patch.yml` 里覆盖 `wecom-bridge` 行：

```yaml
- insert:
    - id: wecom-bridge
      name: dsh-wecom-bridge
      config:
        botId: 'BOT_ID'
        secretRef: WECOM_BOT_SECRET
```

Secret 通过凭据服务读取（它也能读到进程环境变量和 `.env`），所以环境变量 `WECOM_BOT_SECRET=xxx` 就够用；`botId` 也可用 `WECOM_BOT_ID`。也可以在配置里直接写 `secret: '...'`。每次重连都会重新读 Secret，轮换不需要重启。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `botId` | `''` | BotID，回退到 `WECOM_BOT_ID`。 |
| `secret` | 未设置 | 直接内联长连接密钥（推荐用 `secretRef`）。 |
| `secretRef` | `WECOM_BOT_SECRET` | 凭据引用 / 环境变量名。 |
| `qrSource` | `dsh-wecom-bridge` | 扫码接口 `source` 参数值。 |
| `wsUrl` | `wss://openws.work.weixin.qq.com` | 私有部署可覆盖。 |
| `heartbeatMs` | `30000` | `ping` 间隔，两次无回执即重连。 |
| `approvalTimeoutMs` | `300000` | 等待审批卡片点击的时长，超时后交回 GUI（最小 `1000` 毫秒）。 |
| `questionTimeoutMs` | `300000` | 等待问答卡片回复的时长，超时后交回 GUI（最小 `1000` 毫秒）。 |
| `defaultCwd` | `''` | 新建 Session 的工作目录。 |
| `progress` | `true` | 结果/决策推送总开关，`/progress off` 可按会话覆盖。 |
| `ackText` | `收到，正在处理…` | 接到需求时的确认语；即使 `progress: false` 也会发送。 |
| `maxFileBytes` | `20971520` | 收文件与 `/get` 上传的大小上限。 |
| `saveInboundFiles` | `true` | 同时把收到的媒体复制到会话目录。 |
| `allowedUserIds` | `[]` | userid 白名单，空表示不限制。 |
| `stateFile` | `~/.dsh/dsh-wecom-bridge/state.json` | 会话 → Session 绑定表。 |
| `welcomeText` | 内置 | `enter_chat` 事件的欢迎语。 |

## 使用

直接给机器人发文字、文件、图片或图文混排，就会变成该会话对应 Session 的 `sessionController.prompt`；第一条消息会创建并绑定 Session。群聊按 `chatid`、单聊按 `from.userid` 作键，上下文各自保留。

| 命令 | 作用 |
| --- | --- |
| `/new [目录]` | 新建并绑定一个 DSH Session，可指定目录。 |
| `/clear` | 取消当前轮次并绑定新的 DSH Session；旧会话保留但解除绑定。 |
| `/compact` | 通过 DSH 内置命令压缩绑定会话的历史。 |
| `/sessions` | 按**会话标题**列出可见 Session（通过 `sessionQuery.readTitleSnapshots` 读取，回退活动会话与投影提示），附短 ID、聊天绑定与运行状态。 |
| `/use <编号\|ID>` | 把当前会话切到另一个 Session。 |
| `/models [编号\|provider/model]` | 列出可用模型或切换绑定会话的模型。 |
| `/permissions [编号\|名称]` | 列出权限预设（沙箱 + 审批）或切换绑定会话的预设。 |
| `/status` | 连接状态、绑定 Session、Agent 状态、cwd、绑定数。 |
| `/stop` | 取消绑定 Session 的当前轮次。 |
| `/progress on\|off` | 开关当前会话的结果/决策推送（工具与思考始终不推）。 |
| `/files [路径]` | 通过 `ctx.fs` 列目录。 |
| `/read <路径>` | 读文本文件。 |
| `/write <路径> <内容>` | 写文本文件。 |
| `/get <路径>` | 上传该文件并作为企微文件消息发回。 |
| `/whoami` | 查看 chatid / userid / chat_type，方便配白名单。 |
| `/help` | 分组的 markdown 命令列表（会话 / 文件 / 其他）。 |

绑定会话里 DSH 请求审批时，聊天窗口会出现按钮卡片：点 `允许一次` 批准这一次工具调用，点 `拒绝` 拒绝，卡片随后显示结果。按钮只在该会话对应的聊天里有效，并在 `approvalTimeoutMs` 后失效。

智能体提问或提交计划审阅时，聊天里同样会出现按钮卡片：单选直接点选项，多选点完后按「提交」，点「自定义」再发一条文字输入自由答案，或点「跳过」留空；计划审阅点批准选项即返回批准。卡片在 `questionTimeoutMs` 后失效，届时交回 GUI 处理。

## 实现方式

```
企微  ⇄  wss://openws.work.weixin.qq.com  ⇄  lib/wecom.js      （帧、心跳、回执、素材上传）
                                          ⇄  lib/store.js      （chat → sessionId 绑定表）
                                          ⇄  lib/bridge.js     （命令、提示词、结果/决策、文件）
                                          ⇄  lib/config-api.js （配置路由、扫码接入、凭据写入）
                                          ⇄  lib/qr.js         （零依赖 QR SVG 编码器）
                                          ⇄  lib/index.js      （apply：ctx.effect、ctx.on('session/event')）
                                          ⇄  lib/client.js     （plugins.bundle.config 里的配置页）
                                          ⇄  ctx.sessionController / fileUploads / fs / workingDirectory
```

`dsh.bundle.patch.yml` 只插入一个 Host 行（`wecom-bridge`），`dsh.client` 再加浏览器半边。Host 插件声明 `inject` 依赖 `sessionController`、`fileUploads`、`fs`、`sessions`、`workingDirectory`，组合里没有这些服务时不会激活。配置路由通过另一个可选的 `ctx.inject(['webServer'], …)` 效果安装，因此无 Web GUI 的组合也能跑。其余资源都归一个 `ctx.effect` 管理：卸载时中止在途任务、关闭连接、移除事件监听。

结果来自持久化的 Session 事件（`ctx.on('session/event')`），不轮询 `agent/status`，因此冷启动、恢复、GUI 发起、长任务都能覆盖；只接收 `assistant/message`、`turn/end` 和四种决策事件，其余一律在 Host 侧丢弃。轮次之外的错误走 `api-session/error`。

## 传输实现与诊断

客户端使用从 DSH 安装目录（或 profile 的 `node_modules`）解析出的 `ws` 包，**不是** Node/Electron 内置 `WebSocket`：undici 的内置客户端无法与 `wss://openws.work.weixin.qq.com` 完成握手，网关会以 1006 关闭；`ws` 则能正常 `errcode: 0` 认证。`GET config` 返回 `transport`、`opens`、`closes`、`lastFrame`、`lastError`、`subscribeAck` 和最近 20 条日志，同样的日志追加写入 `~/.dsh/dsh-wecom-bridge/bridge.log`。`/status` 与配置面板也会显示连接详情。

## 协议要点

- 一个机器人同时只允许一条有效长连接；收到 `disconnected_event` 说明被别的客户端挤掉，桥接会按最大延迟退避后重连。
- 回复透传回调的 `req_id`，主动推送自己生成；同一聊天的所有发送串行等待回执（SDK 的 per-`req_id` 规则）。
- `stream` 刷新传**全量** content（非增量）、10 分钟内必须 `finish=true`（之后 846608/846604）、上限 20480 UTF-8 字节，SDK 每 `req_id` 队列约 100 帧（社区实现把中间帧压到 85）。把思考与工具调用做成流式刷新既刷屏又会在长任务上失败，所以本桥接**不用 `stream`**：在 24 小时回调窗口内发一条普通 markdown 回复，窗口失效则改用主动 markdown 推送，正文仍按 20480 字节截断。
- 上传分片 512 KiB 原始字节（线上 base64），最多 100 片；`media_id` 有效期 3 天。企微限制单会话 30 条/分钟、1000 条/小时，且主动推送要求用户先在该会话给机器人发过消息。
- `aibot_send_msg` 支持 `markdown`、`template_card`、`file`、`image`、`voice`、`video`；本桥接使用 `markdown` 与 `file`。

参考：[长连接](https://developer.work.weixin.qq.com/document/path/101463)、[回复消息](https://developer.work.weixin.qq.com/document/path/101836)、[主动推送](https://developer.work.weixin.qq.com/document/path/101837)、[上传临时素材](https://developer.work.weixin.qq.com/document/path/101838)、[官方 Node SDK](https://github.com/WecomTeam/aibot-node-sdk)。

## 排障

**连不上。** 检查 `botId` 和 Secret，`/status` 与配置面板会显示 `botId missing` / `secret missing`。`GET config` 的 `transport` 必须是 `ws`；若为 `builtin`，说明没解析到 `ws` 包，握手会 1006 失败。再看 `lastError`、`subscribeAck`、`diagnostics`（同一份历史在 `~/.dsh/dsh-wecom-bridge/bridge.log`）。插件日志在 Harness logger 的 `wecom-bridge` 名下。

**扫码一直没结果。** `generate` / `query_result` 是企微管理后台用的接口而非公开 API，且会话几分钟就过期。重新获取二维码，或改用手动填写 BotID + Secret；面板也提供授权页与授权链接兜底。

**回复有、主动推送没有。** 企微要求用户先在该会话发过消息；另外注意 30/分钟、1000/小时的频率限制。

**文件没进会话附件。** 下载 URL 有效期短，回调到达时立即抓取；加密媒体用的是消息自带的 `aeskey`，不是全局 EncodingAESKey。

**绑定不对。** 删掉 `~/.dsh/dsh-wecom-bridge/state.json`（或 `stateFile`），再发一条消息重新绑定，或用 `/use` 指回已有 Session。

## 许可

MIT。
