# 项目会话与原窗口代发

爱弥斯代发和手机「消息」入口使用[原窗口连接说明](ames-2.md#三种原窗口连接)。其中包括 Codex 桌面、Antigravity 桌面和 DSH Web 的独立授权与实测范围。以下设备目录和后台任务另行配置。

手机在「设备 → DSH 项目会话」（多台电脑时也可从设备右侧更多菜单进入）看**全部**和**关注**。授权的是一部手机和一个 DSH profile，不需要逐个把会话加进手机。全部目录支持按项目、标题/ID 搜索和翻页；未分组、归档也单列。查看指标题和状态元数据，不是逐条聊天历史或共享终端。

「关注」是这部手机的收藏，不影响发送或任务通知。要手动搜索、关注或准备后台消息，请从「设备 → 项目会话 → DSH 目录」选定目标，核对正文后确认。普通聊天统一交给 Astra 按会话授权处理。

在电脑上一次开启这部手机的 DSH profile 发送权限，就可以在该 profile 里选任意可投递的普通会话；不需要逐条加白名单。正在工作的会话按 DSH 原生规则排队，不打断当前轮；可以允许显式发送时唤醒同一个还没加载的现有会话。归档、子会话、需要迁移或身份无法核对的会话不可发送。系统不代答审批。

## 谁可以看到、谁可以操作

- 电脑端默认没有开启这个功能。配置必须明确指定**一部已配对手机**的 `viewerId`。DSH 用 `workspaceScope: all` 一次授权当前 profile 的目录；已有 `workspaceIds` 配置不会自动扩权，显示为「已共享」。只知道会话 ID、改请求发件人或另配对一部手机都不能代替授权。重新配对后设备 ID 会变，需重新授权；关注记录和当前配对隔离。
- `--runtime-only` 不启动 Herdr/Uniflo 读取，不提供终端输入、历史、创建、关闭或工具审批；`--read-only` 则额外拒绝发送。仅去掉 `--read-only` 不会开放发送：DSH 插件也必须明确授权。已有逐条白名单仍保留，不会升级时默默扩大。
- 目录按需读取，不广播给其他设备或模型。它只包含项目和会话标题、ID、状态等元数据，不传聊天历史、文件内容或凭据。标题还是可能敏感。**目录查询与任务文本经过你自己的已认证中转服务**（不是端到端加密）。任务正文和搜索字不写进小爱的常规日志；原运行时会依自己规则保存实际收到的消息。
- 每次发送只走一个目标、一个请求，不自动重试。电脑端在本地私有 `runtime-dispatch/` 留请求 ID、摘要和确实收到的回执，用于去重；不存任务正文。回执未知先核对原会话，不要换一个请求再发同一条。

## DSH：在原来的 WSL 中接入

1. 使用 [DSH 0.2.1-rc.3 与 0.3.0-rc.2 本机插件指南](<../apps/hostd/integrations/dsh/README.md>)，把桥接插件挂到拥有现有会话的那个 DSH Host，设置 `workspaceScope: all` 和 `enableSend: false`。插件入口仅监听同用户可用的 Unix socket，不转发到公网，不借用 DSH 网页的登录 token。配置前核对当前 profile；不要起第二个 DSH 去争用同一个数据目录，也不要打断正在工作的会话。
2. 本机小爱电脑端应与 DSH 用户及 WSL 发行版一致。先执行 `xiaoaixiaoai login --server https://xiaoaixiaoai.example.com --name "WSL"`（换成自有中转地址），用自己的手机审批这台电脑。`xiaoaixiaoai devices` 只在本机查看受信手机的设备 ID，不把配对码或令牌贴到聊天。
3. 存放在 Linux 本地文件系统的自有 `0700` 目录，配置文件 `0600`。以下是**只读示例**，所有值用自己的；不要写入仓库：

```json
{
  "viewerId": "approved-phone-id",
  "dsh": { "socketPath": "/run/user/12345/xiaoaixiaoai-dsh/bridge.sock" }
}
```

```sh
xiaoaixiaoai run --runtime-only --read-only --runtime-config /absolute/private/runtime.json
```

如果 HTTPS 中转必须通过这台电脑上已有、可信的代理，电脑端可另加 `--relay-proxy http://127.0.0.1:<port>`（需要 Node 24.5+，此参数仅用于 `run` 的 WebSocket）。使用 HTTP CONNECT 隧道，仍校验原中转的 HTTPS 证书；不会改系统代理，也不把 DSH 的本机 socket 或 Codex 接口转出去。初次配对的 HTTP 请求必须另走原有可信网络路径。

4. 要开放整个 profile 的发送，在其插件配置设置 `workspaceScope: all`、`enableSend: true`、`sendScope: profile`；不可和 `sendAllowlist` 同用。要让用户明确发送时也能打开未加载的现有会话，另外设置 `resumeExisting: true`。电脑端仍使用 `--runtime-only` 和 `--allow <该手机的设备 ID>`，去掉 `--read-only`。没有明确的发送操作，浏览和关注都不会打开任何会话。原会话的工具授权仍由 DSH 管理。

## DSH 任务通知（0.1.9）

- 更新电脑端和 DSH 插件、自己的中转和 Android 客户端后，手机在后台也能收到**从这部手机发出、已获接收回执**的 DSH 任务通知。不是对其他设备或桌面发来的任务的全局监控。
- **进展**：真实记录了一个执行步骤。**需决定**：记录到了未立即解决的原生审批或 `ask_user_question`。**结束／停止**：跟踪到这一轮的实际结束原因；结束不等于代码或测试验收成功。点通知按会话 ID 定位；问题和审批仍在原 DSH 中处理。
- 通知经过已认证中转，只送发起任务的手机。它不包含任务原文、模型回复、工具参数及审批内容，也没有写入共享助理历史。中转重连后有限度补送；进程停止、长期离线、系统强行停止或禁用通知时不保证送达。可选「关注」页的前台空闲提醒仍是独立功能。
- 旧中转仍可转发目录和发送，但不支持这类推送。升级时保留原数据库、配对记录、模型独立配置和现有 URL；先备份、验证并准备回退，不要用重新配对代替升级。

## Windows Codex：不要把读取保存记录当接管

Windows 桌面用户可以使用[原生消息队列与原窗口回读](ames-2.md#windows-桌面原窗口)。`codexDesktop` 支持固定会话及按本人桌面账号自动发现，与下文的 WebSocket 和本机后台续跑配置互斥。桌面应用可在后台，发送不占用键鼠或剪贴板。已排队只代表桌面队列接纳了输入，电脑端还会按请求编号查找原文和实际轮次。

授权阅读的窗口在执行期间就能看到本轮公开进度。电脑端从桌面索引指定的当前日志段读取，按会话和轮次校验，只提取明确标为 `commentary` 的公开文字。重复写入的进度事件与对应消息合并。推理、工具输出和压缩记录不会成为公开进度。只授权状态的窗口不提供正文。

运行中，`observation.startedAt` 保留开工时刻，`observation.at` 随可读的公开进度推进。文件写入时间、轮询时刻和私有事件都不能证明有进展。会话流和轮询使用同一份投影。进度带 `phase: "commentary"` 与兼容旧端的 `partial: true`，不能作为同轮回信或代发位置。只有本轮结束事件中的答复标记为 `final_answer`。本轮结束本身不证明业务验收通过。

较早的巡查引用可以从原窗口向前翻页。每页最多 100 条，长轮次尽量保留最近两次本人输入。旧页只读，每次读取都复核当前授权、日志段和原文。日志被替换、回滚或切换到新段后，旧位置可能无法重开。托管详情中保留的摘录与实际检查时间可用于回顾当时所见。

独立的 [Codex 连接器指南](<../apps/hostd/integrations/codex/README.md>)适用于**已经拥有目标会话的同一个、可认证的本机 App Server**。电脑端使用 Windows 原生 Node 在和 Codex 相同的一侧运行；不把 WSL 的 `127.0.0.1` 当成 Windows 的 `127.0.0.1`。默认的 Windows Store 桌面程序正在运行，并不能证明它对第三方提供此接口。没有已经核实的同运行时端点，就保持禁用，不读私有历史、猜管道或另起服务抢占旧会话。

用专用的用户私有目录和继承的 Windows ACL 存配置和独立 token 文件；不要放到共享盘或仓库里。默认只读，以下只是给**已核实自有运行时**的格式示意：

```json
{
  "viewerId": "approved-phone-id",
  "codex": {
    "url": "ws://127.0.0.1:4500",
    "tokenFile": "C:\\Private\\XiaoAi\\codex-token.txt",
    "exclusiveWriter": false,
    "threads": [{ "id": "approved-thread-id", "projectId": "test-project", "projectTitle": "指定项目", "canSend": false }]
  }
}
```

原会话直发另需按线程配置 `verifiedWindowCwd` 并实测当前客户端能实时显示。具体前提见[爱弥斯 2.0](ames-2.md)。只有能确保同一 App Server、同一已加载且空闲的线程、且在授权期间不存在其他写入者，才可在受控环境开启 `exclusiveWriter: true`，并按线程设 `canSend: true`。Codex 官方 `turn/start` 无原子空闲前置条件；**默认 Windows 桌面正在与其他客户端并用时，不应打开此项**。要立即从手机接续桌面现有 Codex 会话，可以按 [官方 Remote connections 指南](https://learn.chatgpt.com/docs/remote-connections.md)确认账号是否有该入口；这是 ChatGPT 的功能，不是小爱已经接管。

## 验证边界

- 固定版本 DSH 的 Cordis Loader 已在隔离测试中加载/卸载此插件。自动化测试使用临时套接字和合成会话。新版 DSH Web 另做过专用会话与本地固定回复实测。
- 测试环境使用实际小爱电脑端及本机中转，验证同一身份投递、请求去重、任务事件归属、通知补送及撤销授权。部署状态与隔离测试分开记录。
- Codex 使用受鉴权的本机 App Server 夹具验证协议；用 Windows 原生 Node 解包电脑端预览，15 项连接器、范围和去重测试通过。这个 WebSocket 连接器没有在真实 Windows 桌面会话中验证。独立的 `codexDesktop` 原生队列已用专用会话验证，见上文。未安装到真实手机。

## 会话消息查看与手机端回答（0.2.0）

- 通过新增的 `runtimeSessions.detail` RPC，手机端点击任意可见的 DSH / Codex / Antigravity 会话的「查看对话」，可按需拉取最近一页脱敏消息记录（默认 60 条，仅返回正文、工具调用名与时间，不传环境变量或系统提示前缀），无需在电脑前也能了解会话进展。
- 对于 DSH 中触发 `ask_user_question` 的会话，支持通过 `runtimeSessions.answer` 直接在手机端提交单选、多选及自定义补充回答：
  - **前台等待中（`open`）**：小爱插件监听 `user-questions/request`；若桌面 UI 可用，手机与电脑任一端先提交即生效，另一端自动结束；若当前无桌面等待器（`NO_PROVIDER`），直接由手机端回答接续。
  - **超时挂起（`continued`）**：若问题已超时转为后台挂起，只要该会话处于可发送授权且 `userQuestions.answer` 可用，手机端提交答案后会从挂起点续跑；历史记录或只读会话中的问题仅显示为 `readonly` 预览。

## Windows 本机 Codex 与 Antigravity 接入（0.2.0）

在 Windows 原生环境中以独立电脑端（如 `"Windows 桌面"`）配合 `--runtime-only --runtime-config <path>` 运行时，可通过以下私有配置同时接入本机 Codex 与 Antigravity（文件权限仅当前用户可读）：

```json
{
  "viewerId": "approved-phone-id",
  "codexLocal": {
    "codexHome": "C:\\Users\\<User>\\.codex",
    "enableSend": true
  },
  "antigravity": {
    "brainDir": "C:\\Users\\<User>\\.gemini\\antigravity\\brain"
  }
}
```

- **Codex 本机接入（`codexLocal`）**：以只读模式读取 `state_5.sqlite` `threads` 索引，并通过尾部有限字节窗口（不整文件读入大日志）解析近期 rollout 对话消息与运行状态；仅当 `enableSend: true`、会话未归档、非运行态且原工作目录存在时，才允许从手机经本机 `codex.exe app-server --listen stdio://` 发起一轮续跑（支持经 `RuntimeTaskEvent` 发送进展/需确认/结束通知；与旧版显式 `codex` WS 配置互斥）。
- **Antigravity 只读接入（`antigravity`）**：扫描 `brain/*/transcript.jsonl` 头部项目信息和尾部步骤窗口，提取用户请求、工具调用、助手回复及未解决的 `ask_question` 问题选项（状态标记为 `attention`）。这个示例未配置 `desktop`，反重力在此配置下只读。原窗口发送另需应用托管的 Sidecar。

## 在原会话看图和继续委托（0.3.20）

在手机或桌面打开原会话，点消息里的图片即可看大图、切换、保存。也可以在爱弥斯的聊天或工作台里打开带图汇报，点「引用这张」，再说「把这张的背景改成夜景，让原来的 Agent 继续」。如果刚看过一组图，也可以直接问「第二张和第一张的构图有什么区别？」。爱弥斯会按当时的展示顺序回看图片。遇到多组相似的结果，直接点选最准确。

- Codex 原窗口会话自动识别本会话中已完成的出图事件，也支持同一会话的生成目录。普通项目文件需在私有会话配置的 `imageOutputDirs` 里指定可共享的成品目录，例如 `["/absolute/project/exports"]`，并由 Agent 在完成回复里引用图片的绝对路径。不会遍历项目找图或下载外链。
- 电脑端需在线，原会话须已共享并允许读取。以 `--runtime-only` 启动时需配置 `publishAgents` 和 `allowAssistant`。主动汇报还取决于通知、后台授权和模型对本次交付的判断。分析图片时原图会发给当前配置的视觉模型。请仅共享愿意交给该模型的内容。
- 每条消息最多显示 6 张 JPEG、PNG、WebP 或 GIF，单张最大 24 MiB。一次模型处理最多读取 6 张，共 24 MiB。超出时可以点选单张分次查看。旧版中转附件仍可打开。
- 新图片在聊天记录中只保存来源和元数据。每次取图都校验原会话、消息、授权版本和文件内容。电脑离线、原图不可用或权限变化时不会用别的图代替。继续委托还需原会话的发送权限，且图片事件仍在最近 60 条可核验的记录中。发送时附上该消息中的图片序号和文件名，不把文件转发给其他会话。

## 中转加速检查更新（0.2.0）

- 手机端每隔 4 小时或在「设置 → 检查更新」手动检查最新版本（指向 `momokiana/notionapp` 发布产物）：优先请求已配对中转站的 `/v1/releases/SHA256SUMS` 与 `/v1/releases/<apk>`，不可用时回退到 GitHub Releases / 镜像站，并在下载后强制校验 APK 的 SHA-256 摘要再交由系统安装器安装。
- 说明：`0.1.9` 版本中发布仓库默认关闭，因此需要手动安装一次 `0.2.0` APK 后，后续版本才可直接在应用内自动检测并一键下载更新。

## 统一会话池与爱弥斯联动（0.2.2）

- 如需将各电脑端共享的 DSH、Codex、Antigravity 会话统一发布到手机端首页 Agent 池并开放给中转站助理（爱弥斯）检索、读消息与下发任务，可在私有运行时配置中显式开启 `"publishAgents": true` 与 `"allowAssistant": true`，并在启动参数 `--allow` 中同时包含 `<approved-phone-id>,assistant`：

```json
{
  "viewerId": "approved-phone-id",
  "publishAgents": true,
  "allowAssistant": true
}
```

- **消息与原话**　从消息列表进入原会话。本人和爱弥斯直发均要求原窗口已核验。DSH 当前待答问题用题目卡单独处理。设备页保留的独立后台任务需要另行确认，不会在直发失败后自动接替。
- **爱弥斯跨端检索与安全边界**：爱弥斯可通过 `sessions.list`、`sessions.search`、`read_agent`（支持「反重力」「DSH」「Codex」等别名与关键词检索）统一查看三端会话、跟进进度或给已核验的原会话传话；Antigravity 会话继续强制保持只读（`canSend: false`），无论是手机底部栏还是爱弥斯下发均只查看不写入。
