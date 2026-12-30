# WeCom (企业微信) Connector

> **Scope:** Local-only connector running directly on your computer or paired `orca serve` / `orcad` host. Credentials stay on the host and are never sent to Orca Cloud; the Secret is encrypted in `~/.orca/wecom/apps.enc` when the host has a secret store. Orca connects out to WeCom's official long-connection endpoint (`wss://openws.work.weixin.qq.com`) — no callback URL, no inbound port, no VPN.

---

## English Guide

### Prerequisites

- An Orca desktop or paired server build with local WeCom support (no Orca Cloud sign-in required).
- A WeCom enterprise where you can create a smart robot in the admin console. **Have an enterprise admin create it** — a robot created by a non-admin has its users' WeCom userid encrypted, which breaks owner pairing.
- Your WeCom account (mobile or desktop app) to message the bot.

### Create the robot in the WeCom admin console

1. Sign in to the WeCom admin console (**企业管理后台**) and go to **工作台 → 智能机器人 → 创建机器人**.
2. Set the API mode to **长连接 (long connection)** — not the callback (HTTP) mode. Long connection needs no public endpoint.
3. Copy the **Bot ID** and **Secret**. The Secret is shown once; store it safely.

### Connect in Orca

Two entries lead to the same setup dialog:

- **Settings → Bots → (your bot) → Connectors → Add → WeCom** in the Add catalog, or
- the **WeCom** card under **Settings → Bots** on the bot's Connectors tab.

Paste the **Bot ID** and **Secret** (Bot name and Company name are optional labels), then click **Connect**. Orca saves the Secret locally, updates the bot record (without the Secret), opens the long connection, and waits for WeCom's subscribe answer.

When connect succeeds but the owner isn't known yet, the dialog shows a **pairing code**:

1. In WeCom, open a **direct message** with the bot (single chat — the code is only accepted there).
2. Send exactly `pair <code>`.
3. The bot confirms, and from then on you are its owner: your direct messages start turns without further checks.

The bot greets you when you first enter the single chat, and replies "Working on it" the moment it takes a request; the finished answer arrives as a Markdown message.

### Using your bot in WeCom

- **Direct messages**: message the bot directly to start or continue a conversation.
- **Groups**: add the bot to a group and mention it (`@<bot name> ...`). Without a mention the bot stays silent in groups.
- **Who can ask**: only the paired owner can ask by default. Add teammates under **Who can ask** on the WeCom card once they have messaged the bot; invited people can also answer prompts and stop turns.

### Multiple bots and bot-team collaboration

Each Orca bot can bind its own WeCom robot, and several setups work side by side:

- **Parallel answerers**: connect each Orca bot to its own robot and add them all to the same group. Whoever is mentioned answers — `@BotA` goes to A, `@BotB` goes to B — and the conversations never cross, because each one is keyed to the robot that was addressed. Each robot still keeps to a single connection (see Troubleshooting: bots kicking each other).
- **One front bot, a team behind it**: this is how bots collaborate — through **Orca orchestration**, not through WeCom. Mention only the front bot in the group and hand it the whole task; inside Orca it starts worker bots (`orca orchestration worker-start --spec ...`), collects their results, and posts the finished conclusion back to the group. Workers need **no** WeCom connection of their own; the group only ever sees the front bot.

Minimal setup for the front-bot shape (2 Orca bots, 1 robot):

1. Create one smart robot in the WeCom admin console; connect it to **Bot A** (the front bot) in Orca.
2. Create **Bot B** in Orca with no connectors at all — a pure worker.
3. In the group, mention the front bot: `@front summarize the release notes and let a worker check the open bugs.` Bot A dispatches Bot B inside Orca and posts the combined answer as its own reply.

### Posting from the CLI

From a bot's chat or one of its automation runs, the bot can list reachable chats and post directly as its WeCom bot:

```bash
orca wecom find
# wecom:<botId>:single:<userid>  Maya (owner DM via <bot name>)
orca wecom post wecom:<botId>:single:<userid> 'The build is green.'
orca wecom post wecom:<botId>:group:<chatid> 'Deployed too.'
```

- A ref names the WeCom bot and the place: `wecom:<botId>:single:<userid>` for the paired owner DM, `wecom:<botId>:group:<chatid>` for a group chat. The older bot-less forms (`group:<chatid>`, `single:<userid>`) still work — they mean the conversation that woke the run, or the agent's only WeCom bot. WeCom lets a robot post only where someone has messaged it first, so other chats appear by their `wecom:<botId>:group:<chatid>` id.
- Text is Markdown, up to 20480 bytes. WeCom limits a chat to 30 messages a minute and 1000 an hour; Orca queues posts on its own per-chat budget under that cap.
- Posting to a message ref replies under that message. To answer the conversation that woke the bot, use `orca bot reply`.

### Known limitations

- **Several bots in parallel**: every Orca bot binds its own robot and answers only its own mentions; several robots may sit in one group. What is not supported is one robot connected twice — a second connection with the same Bot ID kicks the first (see Troubleshooting).
- **Media**: inbound images, files, and video are downloaded and decrypted for the agent (voice arrives as its transcript); mixed image-and-text messages are not supported yet, and a file that cannot be read is answered with a notice. Outbound replies can carry files (`orca bot reply --file`) — files up to 20 MB, images up to 10 MB.
- **Markdown cap**: a reply longer than 20480 bytes is truncated with a pointer back to Orca; the full reply rides a `.md` file attachment (`orca-reply.md`).
- **Streaming preview**: while the agent works, its answer grows in place step by step; the final full reply always arrives as its own message and is the authoritative text.
- **Prompt cards**: when the agent asks a question or needs an approval, it posts a button card right in the chat; tapping a button answers it without typing.
- **Rate limits**: WeCom allows 30 posts per minute and 1000 per hour per chat. Orca paces itself under that cap with a per-conversation queue (25 posts/min, with a small burst allowance): posts past the budget wait their turn, and only a conversation saturated past the whole queue drops posts, logged loudly.

### Troubleshooting

- **`subscribe_refused_<errcode>`**: WeCom rejected the subscription — the number is WeCom's own error code. Almost always a wrong Bot ID or Secret (or a deleted/disabled robot). Re-check the credentials in the admin console, then click **Reconnect** on the WeCom card.
- **`subscribe_timeout`**: no subscribe answer arrived in time — the network to `wss://openws.work.weixin.qq.com` is blocked or the platform is busy. Orca keeps retrying in the background; check proxy/firewall and wait for the card to turn **Connected**.
- **Bots kicking each other off (disconnect loops)**: one WeCom robot may hold only **one** long connection. A second connection with the same Bot ID — another computer, another Orca instance, the same bot connected on two machines — kicks the first, and both keep fighting. Check the card's last error (`disconnected_elsewhere`), stop the other connection, and connect each robot on one host only. Several _different_ robots in parallel are fine.
- **No streaming preview appeared**: the reply arrived as one message instead of growing. Either the agent does not emit incremental text (older agent paths reply whole), or the platform refused the first stream frame — Orca then closes the preview for that turn and the full reply comes through the outbox as usual. Nothing is lost; this is the automatic fallback.
- **A card did not narrow (buttons stayed)**: the platform only accepts card updates within 5 seconds of a click. Past that window Orca confirms the answer with a short text message instead of editing the card.
- **Pairing code rejected**: codes expire and only count in a single chat. Reopen the setup dialog for a fresh code and send `pair <code>` in a direct message.
- **Export diagnostics**: open the `⋯` menu on the WeCom card and click **Export diagnostics**. The JSON names connection state, the endpoint, and the last error only — no Secret, message contents, or user ids beyond a `paired` flag.

---

## 简体中文指南

### 前置条件

- 支持本地 WeCom 连接器的 Orca 桌面版或配对的 `orca serve` / `orcad` 主机（无需登录 Orca Cloud）。
- 一个能在管理后台创建智能机器人的企业微信。**建议由企业管理员创建机器人**——非管理员（非超管）创建的机器人，其用户 userid 在回调里是密文，会影响 Owner 配对。
- 你的企微账号（手机或桌面客户端），用于给机器人发消息。

### 在企微管理后台创建机器人

1. 登录**企业管理后台**（work.weixin.qq.com），进入 **工作台 → 智能机器人 → 创建机器人**。
2. API 模式选择**「长连接」**（不要选回调/HTTP 模式；长连接无需公网地址）。
3. 复制 **BotID** 与 **Secret**。Secret 只显示一次，请妥善保存。

### 在 Orca 连接

两个入口打开同一个设置弹窗：

- **设置 → Bots →（你的 bot）→ Connectors → Add → WeCom**（Add 目录），或
- **设置 → Bots** 里 bot 连接器页的 **WeCom** 卡片。

粘贴 **BotID** 与 **Secret**（机器人名称、公司名称为可选备注），点击 **Connect**。Orca 将 Secret 加密存到本机 `~/.orca/wecom/apps.enc`（Bot 记录不含 Secret），发起长连接并等待企微订阅应答。

连接成功但还不知道 Owner 时，弹窗会显示**配对码**：

1. 在企微里打开与机器人的**单聊**（配对命令只在单聊生效）。
2. 原样发送 `pair <code>`。
3. 机器人确认后你就是它的 Owner：之后单聊发消息即可直接开工。

首次进入单聊时机器人会发欢迎语；接到任务先回一句「Working on it」，最终结果以 Markdown 消息回复。

### 在企微里使用机器人

- **单聊**：直接给机器人发消息即可开始或继续对话。
- **群聊**：把机器人拉进群，发言时 **@机器人**。群里未 @ 时机器人不响应。
- **谁可以提问**：默认只有配对的 Owner 能提问。同事给机器人发过消息后，可在 WeCom 卡片的 **Who can ask** 里加入；受邀者同样可以回应提问、批准操作和停止回合。

### 多 bot 并行与协作模式

每个 Orca bot 可以绑自己的企微机器人，两种典型用法并存：

- **多 bot 并行应答**：把每个 Orca bot 各绑一个企微机器人，全部拉进同一个群。@谁谁答——`@BotA` 归 A，`@BotB` 归 B——会话互不串台，因为每个会话按被 @ 的机器人分键。每个机器人仍只能保持一条长连接（见故障排查：互踢）。
- **一个接口 bot + 幕后团队**：bot 之间的协作走 **Orca orchestration**，不走企微。群里只 @ 接口 bot 并把完整任务交给它；它在 Orca 内部派出 worker bot（`orca orchestration worker-start --spec ...`），收齐结果后把最终结论回帖到群里。worker **不需要**自己的企微连接；群里只会看到接口 bot 一个身影。

「接口 bot + worker」的最小配置（2 个 Orca bot，1 个企微机器人）：

1. 在企微管理后台创建一个智能机器人，在 Orca 里绑到 **Bot A**（接口 bot）。
2. 在 Orca 里创建 **Bot B**，不绑任何连接器——纯内部 worker。
3. 在群里 @ 接口 bot：`@front 整理 release notes，并让 worker 检查未关闭的 bug。` Bot A 在 Orca 内部派发 Bot B，然后把汇总结果以自己的名义回帖。

worker 的干活场所是 Orca（会话、工具、文件）；企微始终只是接口 bot 的通道。

### 用 CLI 发送消息

在 bot 聊天或其自动化运行里，bot 可以列出可达会话并以自己的企微机器人身份直接发帖：

```bash
orca wecom find
# wecom:<botId>:single:<userid>  Maya (owner DM via <bot 名>)
orca wecom post wecom:<botId>:single:<userid> '构建通过了。'
orca wecom post wecom:<botId>:group:<chatid> '已部署。'
```

- ref 同时指明企微 bot 和会话：配对 Owner 单聊为 `wecom:<botId>:single:<userid>`，群聊为 `wecom:<botId>:group:<chatid>`。旧的不带 bot 段的写法（`group:<chatid>`、`single:<userid>`）仍然可用——表示唤醒本次运行的那个会话，或该 agent 唯一的企微 bot。企微要求机器人先被发过消息才能主动发帖，其余群只以 `wecom:<botId>:group:<chatid>` 形式出现。
- 文本为 Markdown，上限 20480 字节。企微限频：单会话每分钟 30 条、每小时 1000 条；Orca 在此上限之下按每会话自己的预算排队发送。
- 回复消息 ref 会在该消息下跟帖；要回复唤醒 bot 的会话本身，用 `orca bot reply`。

### 已知限制

- **多 bot 并行**：每个 Orca bot 绑各自的机器人、只应答对自己的 @；多个机器人可以在同一个群里并存。不支持的是一个机器人同时开两条连接——同一 BotID 的第二条连接会把第一条踢下线（见故障排查）。
- **媒体**：入站图片、文件、视频会下载解密后交给 agent（语音以转写文本形式到达）；图文混排（mixed）暂不支持，无法读取的文件会回复提示。出站回复可带文件（`orca bot reply --file`）——文件 ≤ 20 MB、图片 ≤ 10 MB。
- **Markdown 上限**：回复超过 20480 字节会截断，并附「完整内容见 Orca」提示；完整内容以 `.md` 附件（`orca-reply.md`）发出。
- **流式预览**：agent 干活时回复在原消息里逐步增长；最终完整回复总会作为单独一条消息到达，以那条为准。
- **卡片按钮**：agent 提问或请求批准时，直接在群里发一张带按钮的卡片；点按即作答，无需打字。
- **限频**：企微限单会话每分钟 30 条、每小时 1000 条。Orca 在此上限之下用每会话独立的队列节流（25 条/分钟，带少量突发余量）：超出预算的发帖排队等号，只有持续占满整个队列的会话才会丢帖，丢弃会记录日志。

### 故障排查

- **`subscribe_refused_<errcode>`**：企微拒绝了订阅，数字是企微平台错误码。几乎都是 BotID 或 Secret 不对（或机器人已被删除/停用）。回管理后台核对凭据后，在 WeCom 卡片点 **Reconnect**。
- **`subscribe_timeout`**：订阅在时限内没有得到应答——到 `wss://openws.work.weixin.qq.com` 的网络被拦截，或平台繁忙。Orca 会在后台继续重试；检查代理/防火墙，等卡片变回 **Connected**。
- **多个 bot 互踢（反复断线）**：一个企微机器人只能保持**一条**长连接。同一 BotID 的第二个连接——另一台电脑、另一个 Orca 实例、同一 bot 连了两处——会把第一条踢下线，两边反复互踢。看卡片的最近错误（`disconnected_elsewhere`），停掉另一处连接，并保证每个机器人只在一台主机上连接。多个**不同**机器人并行没有问题。
- **没有出现流式预览**：回复直接整条到达而不是逐步增长。可能是该 agent 不产生增量文本（旧路径整段回复），或平台拒绝了首个流式帧——Orca 随即对本回合关闭预览，完整回复照常经 outbox 发出。不会丢内容，这是自动降级。
- **卡片没有收窄（按钮还在）**：平台只在点击后 5 秒内接受卡片更新。超窗后 Orca 改用一条简短文本确认作答，不再编辑卡片。
- **配对码被拒**：配对码会过期，且只在单聊生效。重新打开设置弹窗取新码，在单聊里发送 `pair <code>`。
- **导出诊断**：在 WeCom 卡片的 **⋯** 菜单点 **Export diagnostics**。JSON 只含连接状态、端点与最近错误——不含 Secret、消息内容，也不含用户 id（只有是否已配对的标记）。
