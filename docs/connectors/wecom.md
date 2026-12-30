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

### Posting from the CLI

From a bot's chat or one of its automation runs, the bot can list reachable chats and post directly as its WeCom bot:

```bash
orca wecom find
# single:<userid>  Maya (owner)
# group:<chatid>   Launch
orca wecom post single:<userid> 'The build is green.'
orca wecom post group:<chatid> 'Deployed too.'
```

- A place is the paired owner DM (`single:<userid>`) or a group chat by id (`group:<chatid>`). WeCom lets a robot post only where someone has messaged it first, so other chats appear by their `group:<chatid>` id.
- Text is Markdown, up to 20480 bytes. WeCom limits a chat to 30 messages a minute and 1000 an hour.
- Posting to a message ref replies under that message. To answer the conversation that woke the bot, use `orca bot reply`.

### Known limitations (first release)

- **Media**: inbound images, files, and video are downloaded and decrypted for the agent (voice arrives as its transcript); a file that cannot be read is answered with a notice. Outbound replies can carry files (`orca bot reply --file`) — files up to 20 MB, images up to 10 MB.
- **Markdown cap**: a reply longer than 20480 bytes is truncated with a pointer back to Orca; the full reply rides a `.md` file attachment.
- **Rate limits**: WeCom allows 30 posts per minute and 1000 per hour per chat; Orca backs off and retries within those budgets.
- **One long connection per robot**: a second connection — another Orca instance, or a second computer — kicks the first one. Keep each robot connected on one host only; several robots may connect in parallel, each to its own Orca bot.
- **No template-card buttons**: approval and confirmation flows come as plain text; interactive cards are not supported yet.

### Troubleshooting

- **`subscribe_refused_<errcode>`**: WeCom rejected the subscription — the number is WeCom's own error code. Almost always a wrong Bot ID or Secret (or a deleted/disabled robot). Re-check the credentials in the admin console, then click **Reconnect** on the WeCom card.
- **`subscribe_timeout`**: no subscribe answer arrived in time — the network to `wss://openws.work.weixin.qq.com` is blocked or the platform is busy. Orca keeps retrying in the background; check proxy/firewall and wait for the card to turn **Connected**.
- **The card shows disconnected after it was connected**: another computer or Orca instance opened a second long connection with the same Bot ID and kicked this one. Stop the other connection and click **Reconnect**.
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

### 用 CLI 发送消息

在 bot 聊天或其自动化运行里，bot 可以列出可达会话并以自己的企微机器人身份直接发帖：

```bash
orca wecom find
# single:<userid>  Maya (owner)
# group:<chatid>   Launch
orca wecom post single:<userid> '构建通过了。'
orca wecom post group:<chatid> '已部署。'
```

- 会话 ref：配对 Owner 单聊为 `single:<userid>`，群聊按 id 为 `group:<chatid>`。企微要求机器人先被发过消息才能主动发帖，其余群只以 `group:<chatid>` 形式出现。
- 文本为 Markdown，上限 20480 字节。企微限频：单会话每分钟 30 条、每小时 1000 条。
- 回复消息 ref 会在该消息下跟帖；要回复唤醒 bot 的会话本身，用 `orca bot reply`。

### 已知限制（一期）

- **仅支持文本**：图片、文件、语音、视频入站暂不支持——机器人会回复提示而不是读取内容。出站回复为 Markdown，暂不发文件附件。
- **Markdown 上限**：回复超过 20480 字节会截断，并附「完整内容见 Orca」提示。
- **限频**：企微限单会话每分钟 30 条、每小时 1000 条；Orca 会按预算退避重试。
- **单机器人仅一条长连接**：第二个连接——多开一个 Orca 或第二台机器——会把当前连接踢下线。请只在同一台主机上保持该机器人连接，且同一时刻只连接一个企微机器人。
- **模板卡片按钮不支持**：审批/确认类交互暂以纯文本进行。

### 故障排查

- **`subscribe_refused_<errcode>`**：企微拒绝了订阅，数字是企微平台错误码。几乎都是 BotID 或 Secret 不对（或机器人已被删除/停用）。回管理后台核对凭据后，在 WeCom 卡片点 **Reconnect**。
- **`subscribe_timeout`**：订阅在时限内没有得到应答——到 `wss://openws.work.weixin.qq.com` 的网络被拦截，或平台繁忙。Orca 会在后台继续重试；检查代理/防火墙，等卡片变回 **Connected**。
- **卡片从已连接变为断开**：另一台电脑或另一个 Orca 实例用同一 BotID 开了第二条长连接，把这条踢下线了。停掉另一连接后点 **Reconnect**。
- **配对码被拒**：配对码会过期，且只在单聊生效。重新打开设置弹窗取新码，在单聊里发送 `pair <code>`。
- **导出诊断**：在 WeCom 卡片的 **⋯** 菜单点 **Export diagnostics**。JSON 只含连接状态、端点与最近错误——不含 Secret、消息内容，也不含用户 id（只有是否已配对的标记）。
