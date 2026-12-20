# 虚拟软件公司（harness 架构）

CEO 在控制台提一个想法，系统就为它登记一个独立项目。公司按 harness 运转：

```text
CEO ⇄ Main（只沟通、汇报、在门禁处停下）
         ↓
      Planner（按需求、目标和当前进展决定下一步找哪个 worker，并跟踪进度）
         ↓
      Workers（产品经理、研发、测试、投放、销售、运维、市场与社交媒体运营……可继续新增）
```

阶段门禁不变：

```text
intake → feasibility →（CEO 决定 D1）→ build → ceo-external →（CEO 决定 D2/D3/D4/D6/D7）→ operate
                          └ 不做 / D5 停止 → stopped
```

运行在 Cloudflare Workers 上，用 [Cloudflare Agents SDK](https://developers.cloudflare.com/agents/)（`agents` 包）实现。Main、Planner 和各 worker 的决策都先走大模型：Workers AI（`@cf/meta/llama-3.3-70b-instruct-fp8-fast`）优先，失败时改用 DeepSeek（`deepseek-chat`），再失败才回退到原有规则逻辑。每个 agent 有自己的系统提示词，决策由模型在提示词和当前上下文上推理得出。CEO 门禁仍由代码强制，模型只做理解和表达，不能绕过公开部署、投放、报价收款的判定。CEO 批准开发后，研发用 Cursor Cloud Agents 在本项目独立 GitHub 仓库里写代码。产品仓库的 PR 在 CI 通过后自动合并并交给测试；测试不通过退回研发。

需求来源：Project 资料库中的《通用公司框架》《想法启动流程》《虚拟软件公司落地说明》与 `docs/company/templates/`（模板已复制到本仓库 `templates/`）。

## 第一期做了什么

| 阶段 | 自动产出的交接物 | worker |
| --- | --- | --- |
| intake | 想法卡 | 产品经理 |
| feasibility | 市场与竞品调研；竞品监控名单与节奏、监控基线；可行性备忘录 | 竞品调研、竞品长期监控、产品经理 |
| 门禁 D1 | CEO 在控制台决定：做 / 不做 / 改方向 / 只验证先不开发 | CEO（Main 停下等待） |
| build（D1=做 之后） | 需求与验收；研发计划与交付说明；测试计划与报告；发布检查单、环境与回滚；投放计划、素材草稿、预算申请；销售手册、演示脚本、报价草稿、线索表；首份竞品周报；市场与社交媒体计划、内容草稿 | 产品经理、研发、测试、运维、推广投放、销售、竞品长期监控、市场与社交媒体运营 |
| 门禁 D2/D3/D4/D6/D7 | CEO 分别决定：是否公开上线、是否花钱投放、是否对外报价收款、是否在推特（X）发帖、是否在 Reddit 发帖（社媒渠道来自可插拔注册表，加渠道自动扩展） | CEO（Main 停下等待） |

- **Main** 只和 CEO 沟通：用自己的系统提示词理解 CEO 的话，结合项目状态和待批准事项作答。不派工、不写交接物。门禁决定仍由代码校验并记录，回复文案由模型生成。
- **Planner** 根据需求、目标、当前进展、交接物状态和门禁状态，用模型决定下一步找哪个 worker，并写出推理。提示词列出合法 `kind` 枚举和示例 JSON。模型若把阶段名或角色名误写成 `kind`，代码会归一到当前合法选项；仍对不上就重试一次，只有重试仍失败才回退到规则。
- **Worker** 在 `src/harness/registry.ts` 注册，每人有自己的提示词和工具。写交接物或开工、登记结论、执行对外动作前，先用自己的提示词做决策。
- 每份交接物页眉都写本项目的 slug 和名称，并标「草稿，未经 CEO 批准不得对外使用」。
- 每份交接物在页眉和控制台里都标明实际用的模型（Workers AI、DeepSeek 备用或模板占位）。
- 控制台「Harness 分工」展示 Main、Planner 和各 worker 当前在干什么。
- 控制台「和 Main 对话」按项目保存。CEO 发消息后，Main 用模型回答进展、待批准事项和下一步。对话不能代替门禁。
- 控制台「Planner 决策过程」展示当时保存的推理：通道、需求、目标、当前进展、下一步以及为什么。历史决策可点开。
- 控制台「Planner 调用 worker」按时间列出每次调用：谁、决策、输入、产出、成功或失败，可点开看详情。

### 怎样新增一个 worker 角色

1. 在 `src/harness/registry.ts` 的 `WORKERS` 数组里加一条：`id`、`title`、`duty`、`prompt`、`tools`。
2. 如需交接物，在 `src/domain/catalog.ts` 的 `HANDOFFS` 里挂上该 `role`，并补 `templates/` 后执行 `npm run templates`。
3. Planner 按注册表和交接物依赖派工，不必改派工名单。控制台会自动列出新角色。

### 研发流水线（D1=做 之后）

```text
build 阶段草稿齐（含需求与验收、研发计划）
  → 建本项目独立 GitHub 仓库（私有，带 README；用 GITHUB_TOKEN，或 CEO 先建好再在控制台填地址）
  → Cursor Cloud Agent 按需求写最小可用代码，在新分支提交并开 PR（用 CURSOR_API_KEY）
  → 等 PR 的 CI 全部通过后，研发侧自动 squash 合并（产品仓库的 PR 不需要 CEO 批准；用 GITHUB_TOKEN）
      CI 失败：不合并，退回 Cursor 在原 PR 分支上修复
  → 测试岗按「第一期需求与验收」实测，在控制台登记结论
      不通过：不部署，退回 Cursor 从最新 main 开新 PR 修复，修好后重新走 CI → 合并 → 测试
  → 测试通过后，运维把代码部署到本项目自己的 Worker 内部预览（workers.dev + ACCESS_TOKEN 内部口令），在控制台登记地址
  → CEO 批准 D2 且测试通过后，系统把代码部署到本项目自己的 Worker 并公开
```

- build 阶段草稿全部完成后自动启动一次；配置不全时停在「等待配置」并写明缺什么，CEO 补好后在控制台「启动研发」重试。
- 产品代码永远不写进公司系统仓库 `mon2026/agents`；一个仓库只能属于一个项目；同名仓库已存在时不抢用。
- Cursor 的进度和 PR 的 CI 每 2 分钟同步一次（最多约 6 小时），控制台显示 Cursor agent 链接、分支、PR 和已合并的 PR。
- 合并时带上 CI 检查过的提交 sha，PR 之后又有新提交时 GitHub 会拒绝合并，下次同步再检查；仓库没有任何 CI 检查时一直等待，不会合并。Cursor 研发 agent 自己不合并。
- CI 失败和测试不通过一共最多退回研发 3 次，之后停在「失败」等人工处理。
- 测试结论没登记「通过」之前不能登记内部预览部署。
- 内部预览仍由运维登记，不等于公开上线。D2 批准且测试通过后，系统会真正部署到本项目独立 Worker 并打开公开访问。启动研发、登记测试结论和登记内部预览都要手动输入 slug 确认。

### 项目隔离

一个想法对应一个 `ProjectAgent` 实例（Durable Object，实例名就是 slug），状态、交接物、CEO 决定和审计记录都存在这个实例自己的 SQLite 里。`CompanyAgent`（唯一实例 `hq`）只负责 slug 唯一性和项目列表。A 项目的决定在代码上无法影响 B 项目；作决定时还必须手动输入本项目 slug 确认。

### CEO 门禁怎样在代码里强制

门禁规则集中在 `src/domain/gates.ts`，所有改变状态的入口都要经过它：

- **批准开发**：没有 D1「做」时，build 阶段任何 worker 都不能派工（Planner 选下一步时检查一次，worker 执行时再检查一次）。
- **公开上线**：需要 D2「批准」，且测试结论为「通过」。
- **花钱投放**：需要 D3「批准」，且批准时必须写预算上限。
- **对外报价收款**：需要 D4「批准」，且批准时必须写价格或折扣边界。
- **社媒发帖（多渠道可插拔）**：渠道来自注册表 `src/external/social-channels.ts`（首批 X=推特 D6、Reddit D7）。每个渠道的发帖是独立对外动作：需要对应门禁「批准」，且测试结论为「通过」。批准前只生成草稿，不调用任何 API；未开启的渠道不生成草稿、不推待批。D5 仍只用于研发多次失败后的继续、转向或停止。
- **项目级渠道开启**：市场与社交媒体运营写市场计划时根据项目特点建议开启哪些渠道（LLM 决策，理由写进交接物），作为项目默认；CEO 可在控制台「社媒发帖渠道」卡片里逐渠道开/关（`POST /api/projects/:slug/channels`）。
- 每个决定都必须写 CEO 原文；没有原文视为未批准。同一编号以最后一次决定为准，历史全部保留。
- **批准后真正执行。** D2 批准后公开部署本项目 Worker；D3 批准后在预算内投放；D4 批准后在价格边界内对外报价；社媒渠道批准后逐渠道调用对应 API（X：`POST /2/tweets`；Reddit：`POST /api/submit` 发文本帖）。未批准一律拒绝。缺 Cloudflare、广告、发信、收款账号或社媒渠道凭据时明确失败，并把结果写回项目记录和控制台，不会假装已执行。
- 所有 `/api` 接口都要 CEO 令牌（`CEO_TOKEN`）；Agents SDK 默认的 `/agents/*` WebSocket 路由不对外暴露，客户端不能直接改 Agent 状态。

## 本地运行

需要 Node.js 22+。

```bash
npm ci
cp .dev.vars.example .dev.vars   # 改一下 CEO_TOKEN
npm run dev                       # 离线模式：http://localhost:8787
```

打开 <http://localhost:8787>，输入 `.dev.vars` 里的 `CEO_TOKEN`，就能提交想法、和 Main 对话、看 Planner 决策与 worker 调用、看各项目阶段和交接物、作决定。

两种本地模式：

| 命令 | 模型 | 需要登录 Cloudflare | 费用 |
| --- | --- | --- | --- |
| `npm run dev` | 模板模式：交接物为带项目信息的模板占位稿 | 否 | 无 |
| `npm run dev:ai` | Workers AI（`@cf/meta/llama-3.3-70b-instruct-fp8-fast`） | 是，先 `npx wrangler login` | 消耗该账号的 Workers AI 额度；超出免费额度会计费 |

`npm run dev` 使用 `wrangler.jsonc` 里的 `offline` 环境（没有 AI 绑定）。启动时 wrangler 会提示 `"ai" exists at the top level, but not on "env.offline"`，这是有意的，可以忽略。

Main 回复、Planner 决策、worker 决策和交接物生成走同一条回退链：先用 Workers AI；调用失败（未登录、额度用完、模型不可用）且配置了 `DEEPSEEK_KEY` 时改用 DeepSeek；DeepSeek 也失败或没配置时，决策回退到原有规则逻辑，交接物回退为模板占位稿。每次的实际通道和模型都写进审计记录或决策记录，流程不中断。规则逻辑保留为最后一级兜底。换模型改 `wrangler.jsonc` 的 `AI_MODEL`，DeepSeek 模型可用变量 `DEEPSEEK_MODEL` 覆盖（默认 `deepseek-chat`）。提示词里不放任何密钥。

**调研岗联网搜索**：调研类交接物（想法卡、市场与竞品调研、竞品监控名单、竞品监控基线、可行性备忘录）生成前，先用 DeepSeek Search API（`POST https://api.deepseek.com/v1/tools/search`，用 `DEEPSEEK_KEY` 认证，搜索免费）按项目主题搜真实资料，注入 prompt 并要求模型用 `[标题](url)` 标注来源；搜索结果之外的信息仍按「待核实」处理，不得编造。搜索失败或没有结果时降级为无搜索生成（warning 记录在审计里），流程不中断；模板模式不搜索。

## 测试

```bash
npm test            # vitest + @cloudflare/vitest-plugin，在 workerd 里跑
npm run typecheck
npm run check       # 类型检查 + 测试 + wrangler deploy --dry-run（只打包，不上传）
```

测试覆盖：门禁规则、阶段推进、决定校验；鉴权；从提交想法到 D1 门禁的完整链路；D1 批准后 build 阶段草稿全部生成（含市场与社交媒体）；harness 注册表、Planner 派工、Main 门禁汇报、Main 对话和 Planner 决策说明；未批准时对外动作被拒、批准后真正执行并把结果写回；缺外部账号时明确失败；项目之间互不影响；改方向后重做可行性；Workers AI 返回解析、DeepSeek 备用与模板回退；Notion 块转换与分批写入；研发流水线（D1 前拒绝、自动建仓、Cursor 开工与完成、CI 通过后自动合并、CI 失败退回原 PR 修复、测试不通过退回并开新 PR、测试通过前不能登记部署、仓库归属校验、Cursor 无权限时失败、内部预览登记）。GitHub、Cursor、DeepSeek 在测试里由 `test/mock-services.ts` 假服务代替，不会真的调用。

## 配置

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `CEO_TOKEN` | 密钥，必填 | CEO 控制台令牌。本地写在 `.dev.vars`；部署用 `npx wrangler secret put CEO_TOKEN` |
| `LLM_MODE` | 变量 | `workers-ai`（默认）或 `template` |
| `AI_MODEL` | 变量 | Workers AI 模型 ID |
| `NOTION_TOKEN` | 密钥，可选 | Notion 内部集成令牌。不配置就不同步 |
| `DEEPSEEK_KEY` | 密钥，可选 | Workers AI 不可用时写交接物的备用模型；也是调研岗联网搜索（DeepSeek Search API，搜索本身免费）的认证 |
| `CURSOR_API_KEY` | 密钥，可选 | 研发写代码用的 Cursor API key（需要 Cloud Agents 权限） |
| `GITHUB_TOKEN` | 密钥，可选 | 在 `GITHUB_OWNER` 名下建仓的令牌（fine-grained PAT 需 Administration 写、Contents 写；自动合并还需 Pull requests 写、Checks 读）。不配置时由 CEO 建好仓库后在控制台填地址 |
| `GITHUB_OWNER` | 变量 | 产品仓库所在 GitHub 账号，默认 `mon2026` |
| `COMPANY_REPO` | 变量 | 公司系统仓库，产品代码禁止写入，默认 `mon2026/agents` |
| `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` | 密钥 / 变量，可选 | D2 批准后部署产品 Worker。Token 需 Workers Scripts Write。`GITHUB_TOKEN` 还需 Contents 写、Actions 写、Secrets 写 |
| `ADS_API_URL`、`ADS_API_TOKEN`、`ADS_ACCOUNT_ID` | 密钥 / 变量，可选 | D3 批准后调用的广告投放接口和账户。缺任何一项都会失败并说明缺什么 |
| `RESEND_API_KEY`、`QUOTE_FROM_EMAIL` 或 `EMAIL_API_URL`、`EMAIL_API_TOKEN` | 密钥 / 变量，可选 | D4 批准后的发信通道 |
| `STRIPE_SECRET_KEY` 或 `PAYMENT_API_URL`、`PAYMENT_API_TOKEN` | 密钥 / 变量，可选 | D4 批准后的收款通道 |
| `QUOTE_RECIPIENT` | 变量，可选 | 默认报价对象邮箱。没有真实客户时系统不会编造 |
| `X_ACCESS_TOKEN` | 密钥，可选 | D6 批准后发推。在 [developer.x.com](https://developer.x.com) 创建应用，签发带 `tweet.write` 的用户访问令牌，再写入 Cloudflare dashboard 里 Worker `virtual-software-company` 的 secret。缺这项时发帖失败并写明要配这个名字 |
| `REDDIT_CLIENT_ID`、`REDDIT_CLIENT_SECRET`、`REDDIT_USERNAME`、`REDDIT_PASSWORD` | 密钥，可选 | D7 批准后在 Reddit 发帖。在 [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps) 创建 **script** 应用后，把 client id、secret 和发帖账号的用户名、密码写入 Worker secret。四项要配齐，缺任何一项都明确失败 |
| `TELEGRAM_BOT_TOKEN` | 密钥，可选 | CEO Telegram 群通知和一键批准。在 Telegram 找 [@BotFather](https://t.me/BotFather) 发 `/newbot` 创建机器人，把令牌写入 Worker secret，再调用一次 `POST /api/telegram/setup` 注册 webhook |
| `TELEGRAM_CHAT_ID` | 密钥，可选 | 绑定的 CEO 群 chat id。**已设置时以它为准**，`/bind` 不能换绑；不填时在群里发 `/bind` 首次绑定，之后 CEO 可在新群 `/bind` 换绑 |
| `TELEGRAM_WEBHOOK_SECRET` | 密钥，可选 | webhook 校验用的 secret_token。不填时复用 `CEO_TOKEN` |
| `CURSOR_MODEL`、`DEEPSEEK_MODEL` | 变量，可选 | 覆盖默认模型 |
| `NOTION_PARENT_PAGE_ID` | 变量 | Notion「虚拟软件公司」总页 ID，默认已填 `43b5ada3efdd817d8954f6332238820e` |

不要把任何密钥写进仓库。`.dev.vars` 已被 `.gitignore` 忽略。

### 可选：Notion 同步

1. 在 Notion 建一个内部集成，把「虚拟软件公司」总页分享给它。
2. 本地：在 `.dev.vars` 加 `NOTION_TOKEN=...`；部署后：`npx wrangler secret put NOTION_TOKEN`。

配置后，每个想法第一次产出交接物时会在总页下建立「想法名称（slug）」项目页，每份交接物和「CEO 决定记录」作为它的子页面；交接物重做时归档旧页、写入新页。Notion 出错只写审计记录，不影响项目推进。

### 可选：Telegram 群通知与一键批准

1. 在 Telegram 找 [@BotFather](https://t.me/BotFather) 发 `/newbot`，按提示起名，拿到机器人令牌。
2. 把机器人拉进 CEO 群（或直接和机器人私聊）。
3. 在 Cloudflare dashboard 里 Worker `virtual-software-company` 的 Settings → Variables and Secrets 添加 secret `TELEGRAM_BOT_TOKEN`。
4. 用 CEO 令牌调用一次 `POST /api/telegram/setup` 注册 webhook（secret_token 默认复用 `CEO_TOKEN`，也可用 `TELEGRAM_WEBHOOK_SECRET` 单独指定）。
5. 在群里发 `/bind` 绑定本群和 CEO 用户。

**绑定与换绑的优先级**：

- `TELEGRAM_CHAT_ID` secret **未设置**（默认）：`/bind` 首次可绑定任意群；之后**已记录的 CEO 用户**在新群发 `/bind` 即把绑定切到新群，旧群自动失效（消息按「其他群」忽略），换绑时补推存量待批。其他用户在任何群里 `/bind` 都会被拒绝并提示。
- `TELEGRAM_CHAT_ID` secret **已设置**：以 secret 为准，`/bind` 不能换绑；要换群请更新该 secret。
- `/start` 只打招呼，不改变绑定（避免 CEO 打开机器人私聊时被自动 `/start` 意外换绑）。

之后：CEO 在绑定群发消息会先做**意图识别**（LLM 判定，失败回退规则），按意图路由：

- **新想法/调研请求**（「调研一下X」「做个X」「我有个想法…」）：先按名称/主题/slug 匹配已有项目——有相似的**续接该项目**（回复该项目进展与下一步，并继续推进它的流水线）；没有相似的**登记新项目**并自动进入调研流程（想法卡 → 竞品调研 → 可行性 → …），回复会说明走了哪条路径（续接项目 X / 新项目 Y）与下一步。
- **方向澄清/修改**（「X 指的是 Y」「不是 A 是 B」「改成 Z」）：匹配目标项目后把 CEO 原文**写进项目记录**（追加到想法原文），并按新方向**重做已生成的交接物**（重做不受当前阶段限制，build 交接物仍受 D1 门禁）；重做完成后推送通知到群里，门禁状态不变。
- **行动指令**（「开始」「继续」「接着做」）：让匹配（或最近更新）的项目继续推进流水线。
- **纯进展询问**：回最近更新项目的状态报告。
- **「项目列表」**：回复全部项目的 slug/名称/阶段清单。
- **`@slug 消息`**：指定项目对话。

新的待批事项（D1 起的全部编号，含各社媒渠道门禁）会推送到群里并带「批准」按钮，点按钮走和 console 一键拍板完全相同的门禁路径，审计记录「Telegram 一键批准」；其他群和非 CEO 用户一律忽略。未批准不执行任何对外动作，LLM 不能绕过门禁。

子请求预算：Worker 单次调用的子请求有上限，harness 每产出一份交接物就排队下一次 invocation（`runHarness` 自带 budget），整条流水线不再挤在一次调用里，避免「Too many subrequests」导致研发启动失败。

### 社媒发帖渠道（可插拔注册表）

渠道注册表在 `src/external/social-channels.ts`，类似 harness 的 worker 注册表：每个渠道一条定义（id、名称、决策编号、凭据检查、草稿写作要求、发帖函数、CEO 配置指引）。首批两个渠道：X（推特，D6）和 Reddit（D7）。**加新渠道（如 Telegram 频道）只需在注册表里加一条定义**，门禁、待批推送、健康检查和控制台展示自动生效。

- **项目级开启**：每个项目记录开启的渠道。市场与社交媒体运营写市场计划时根据项目特点建议开启哪些渠道（LLM 决策，理由写进交接物「社媒发帖渠道建议」），作为默认；CEO 可在控制台「社媒发帖渠道」卡片逐渠道开/关。
- **按渠道生成草稿**：只对已开启的渠道生成草稿，每渠道适配各自文风（X 短文 280 字内；Reddit 文本帖：标题 + 正文 + 目标版面）。未开启的渠道不生成草稿、不推待批。
- **逐渠道门禁**：每个渠道一个独立决定（X=D6、Reddit=D7），CEO 逐渠道批准、逐渠道执行，审计记录渠道；未批准不执行，LLM 不能绕过。测试未通过时不能批准任何社媒发帖。
- **健康检查**：`/api/health` 的 `socialChannels` 数组按渠道显示 configured，控制台健康栏逐渠道加徽章。

#### 可选：Reddit 凭据

1. 用发帖账号登录 [reddit.com/prefs/apps](https://www.reddit.com/prefs/apps)，点「create another app...」，类型选 **script**，名字随意，redirect URI 填 `https://example.com`（script 应用不会用到）。
2. 创建后记下应用页面的 client id（应用名下方那串字符）和 secret。
3. 在 Cloudflare dashboard 里 Worker `virtual-software-company` 的 Settings → Variables and Secrets 添加四个 secret：`REDDIT_CLIENT_ID`、`REDDIT_CLIENT_SECRET`、`REDDIT_USERNAME`、`REDDIT_PASSWORD`（发帖账号的用户名和密码）。
4. 健康检查 `socialChannels` 里 Reddit 显示 `configured: true`（控制台健康栏「Reddit：已配置」）。

之后：项目测试通过后市场运营对已开启 Reddit 的项目生成文本帖草稿（标题、正文、目标版面，币圈社区优先）；CEO 批准 D7 后调用 Reddit API 真实发帖；缺凭据时明确失败并写明要配哪四个 secret。

## 接口

所有接口（除 `/api/health` 和 `/api/telegram/webhook`）都要 `Authorization: Bearer <CEO_TOKEN>`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 运行模式，以及 Notion、DeepSeek、Cursor、GitHub、公开部署、投放、报价收款、Telegram 是否已配置；`socialChannels` 数组按渠道显示社媒配置（只给是否，不给值） |
| GET | `/api/projects` | 项目列表 |
| POST | `/api/projects` | 提交想法 `{name, idea, slug?}` |
| GET | `/api/projects/:slug` | 项目状态、交接物、决定、审计、门禁状态，Main / Planner / 各 worker 分工，以及 Main 对话、Planner 决策过程和 worker 调用记录 |
| POST | `/api/projects/:slug/messages` | CEO 给 Main 发消息 `{text}`。Main 回复进展、待批准事项和下一步。对话按项目保存，不能代替门禁 |
| GET | `/api/projects/:slug/export` | 按工作副本目录结构导出全部 Markdown，可复制到资料库 `docs/company/projects/<slug>/` |
| POST | `/api/projects/:slug/decisions` | CEO 决定。一键批准 `{id, oneClick: true}`，原文记为「控制台一键批准」。拒绝或其他结论仍要 `{id, outcome, note, limit?, confirm: slug}` |
| POST | `/api/projects/:slug/regenerate` | 重做某阶段交接物 `{stage, keys?}`，同样受门禁约束 |
| POST | `/api/projects/:slug/actions` | 执行对外动作 `{kind, note?, recipient?, amount?}`；社媒发帖的 kind 是 `social_post:<渠道 id>`（如 `social_post:x`、`social_post:reddit`）。未批准返回 403，批准后真正执行，失败时说明原因 |
| POST | `/api/projects/:slug/channels` | CEO 调整本项目的社媒发帖渠道 `{channels: ["x", "reddit"]}`；开启后自动补生成草稿并推待批，关闭后不再生成草稿、不推待批 |
| POST | `/api/projects/:slug/engineering` | 研发流水线：`{op: "start", confirm, repoUrl?, repoName?}` 启动或重试；`{op: "refresh"}` 立即同步 Cursor 进度和 PR 的 CI；`{op: "record-test", confirm, verdict: "通过"|"不通过", note}` 测试岗登记结论（不通过即退回研发）；`{op: "record-deploy", confirm, url, note?}` 登记内部预览地址；`{op: "record-production", confirm, note}` 登记公开上线后的生产问题并退回研发 |
| POST | `/api/telegram/webhook` | Telegram 更新回调。用 setWebhook 的 `secret_token`（`X-Telegram-Bot-Api-Secret-Token` 头）验证，不走 CEO 令牌。CEO 群消息走 Main 并回复群里；「批准」按钮走和 console 一键拍板完全相同的门禁 |
| POST | `/api/telegram/setup` | CEO 令牌。配好 `TELEGRAM_BOT_TOKEN` 后调用一次，向 Telegram 注册 webhook |

## 代码结构

```text
src/index.ts              Worker 入口：鉴权、REST 接口、静态控制台
src/agents/project.ts     ProjectAgent：一个想法一个实例；Main 对接 CEO，Planner 派工，worker 执行
src/agents/company.ts     CompanyAgent：slug 登记处
src/harness/registry.ts   worker 注册表：提示词、工具、职责；新增角色从这里加
src/harness/planner.ts    按进展决定下一步 worker，并生成控制台分工视图
src/harness/main.ts       Main 给 CEO 的进展汇报和对话回复
src/domain/gates.ts       阶段门禁与 CEO 决定规则（纯函数，单测覆盖）
src/domain/catalog.ts     交接物定义、依赖与写作要求
src/domain/render.ts      README / STATUS / CEO 决定记录的渲染
src/llm.ts                Workers AI 调用、DeepSeek 备用、按 worker 提示词生成、模板回退
src/engineering.ts        GitHub 建仓、Cursor Cloud Agents 调用、研发任务书
src/external/             D2 公开部署、D3 投放、D4 报价收款的真实执行
src/notion.ts             可选 Notion 同步
templates/                交接物模板原文；改完执行 npm run templates 重新生成 src/templates.generated.ts
public/                   CEO 控制台（原生 HTML/JS）
test/                     测试
```

## 部署（需要 CEO 批准）

部署会在 Cloudflare 账号里创建 Worker 和 Durable Object，属于需要 CEO 拍板的动作。获批后的步骤：

1. CEO 确认部署目标 Cloudflare 账号，以及是否接受 Workers AI 用量计费（Durable Objects 的 SQLite 存储在 Workers 免费计划可用；Workers AI 有每日免费额度，超出部分按量计费）。
2. 访问入口：CEO 已选定 `*.workers.dev` 地址（`workers_dev: true`），访问只靠 `CEO_TOKEN` 把关；`preview_urls` 保持关闭。以后如需更强保护，可改用自定义域名并加 Cloudflare Access。
3. `npx wrangler login`（或使用账号自有的 API Token）。
4. `npx wrangler secret put CEO_TOKEN`，填一个足够长的随机值；需要 Notion 时再 `npx wrangler secret put NOTION_TOKEN`。
5. `npm run check` 通过后执行 `npx wrangler deploy --env=""`（使用带 Workers AI 的顶层配置；不要部署 `offline` 环境）。

回滚：`npx wrangler rollback` 回到上一版本代码；Durable Object 里的数据不随代码回滚。

## 目前不做什么

- 内部预览仍由运维登记；公开上线只在测试通过且 CEO 批准 D2 之后由系统执行。
- 竞品调研和监控不联网，只基于模型知识，所有竞品信息标「待核实」，需要人工按公开来源核对。
- 不自动定时生成周报（避免无人值守地消耗模型额度）；周报在 build 阶段生成一份，可手动重做。
- 未批准时不投放、不报价、不收款。批准后若广告、发信或收款通道未配置，会失败并写明缺什么。
