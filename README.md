# 虚拟软件公司（第一期 MVP）

CEO 在控制台提一个想法，系统就为它登记一个独立项目，再由各岗位 agent 按阶段门禁推进：

```text
intake → feasibility →（CEO 决定 D1）→ build → ceo-external →（CEO 决定 D2/D3/D4）→ operate
                          └ 不做 / D5 停止 → stopped
```

运行在 Cloudflare Workers 上，用 [Cloudflare Agents SDK](https://developers.cloudflare.com/agents/)（`agents` 包）实现，模型用 Workers AI，不需要任何外部模型 API key。

需求来源：Project 资料库中的《通用公司框架》《想法启动流程》《虚拟软件公司落地说明》与 `docs/company/templates/`（模板已复制到本仓库 `templates/`）。

## 第一期做了什么

| 阶段 | 自动产出的交接物 | 岗位 agent |
| --- | --- | --- |
| intake | 想法卡 | 产品经理 |
| feasibility | 市场与竞品调研；竞品监控名单与节奏、监控基线；可行性备忘录 | 竞品调研、竞品长期监控、产品经理 |
| 门禁 D1 | CEO 在控制台决定：做 / 不做 / 改方向 / 只验证先不开发 | CEO |
| build（D1=做 之后） | 需求与验收；研发计划与交付说明；测试计划与报告；发布检查单、环境与回滚；投放计划、素材草稿、预算申请；销售手册、演示脚本、报价草稿、线索表；首份竞品周报 | 产品经理、研发、测试、运维、推广投放、销售、竞品长期监控 |
| 门禁 D2/D3/D4 | CEO 分别决定：是否公开上线、是否花钱投放、是否对外报价收款 | CEO |

- 协调者逻辑在每个项目的 Agent 里：登记项目、按阶段派工、收交接物、在门禁处停住、写审计记录。
- 每份交接物页眉都写本项目的 slug 和名称，并标「草稿，未经 CEO 批准不得对外使用」。
- 研发第一期只出研发计划与交付说明草稿，不建产品仓库、不写产品代码。
- 测试结论固定为「未测试（尚无可运行版本）」，所以 D2「公开上线」在第一期无法被批准，这是有意的。

### 项目隔离

一个想法对应一个 `ProjectAgent` 实例（Durable Object，实例名就是 slug），状态、交接物、CEO 决定和审计记录都存在这个实例自己的 SQLite 里。`CompanyAgent`（唯一实例 `hq`）只负责 slug 唯一性和项目列表。A 项目的决定在代码上无法影响 B 项目；作决定时还必须手动输入本项目 slug 确认。

### CEO 门禁怎样在代码里强制

门禁规则集中在 `src/domain/gates.ts`，所有改变状态的入口都要经过它：

- **批准开发**：没有 D1「做」时，build 阶段任何岗位都不能派工（派工入队时检查一次，队列执行时再检查一次）。
- **公开上线**：需要 D2「批准」，且测试结论为「通过」。
- **花钱投放**：需要 D3「批准」，且批准时必须写预算上限。
- **对外报价收款**：需要 D4「批准」，且批准时必须写价格或折扣边界。
- 每个决定都必须写 CEO 原文；没有原文视为未批准。同一编号以最后一次决定为准，历史全部保留。
- **系统本身不会执行任何对外动作。** 即使 CEO 已批准，「请求执行」也只登记执行请求，由 CEO 或获授权的人在真实账号中手动操作。代码里没有部署、付款、发信或报价的实现。
- 所有 `/api` 接口都要 CEO 令牌（`CEO_TOKEN`）；Agents SDK 默认的 `/agents/*` WebSocket 路由不对外暴露，客户端不能直接改 Agent 状态。

## 本地运行

需要 Node.js 22+。

```bash
npm ci
cp .dev.vars.example .dev.vars   # 改一下 CEO_TOKEN
npm run dev                       # 离线模式：http://localhost:8787
```

打开 <http://localhost:8787>，输入 `.dev.vars` 里的 `CEO_TOKEN`，就能提交想法、看各项目阶段和交接物、作决定。

两种本地模式：

| 命令 | 模型 | 需要登录 Cloudflare | 费用 |
| --- | --- | --- | --- |
| `npm run dev` | 模板模式：交接物为带项目信息的模板占位稿 | 否 | 无 |
| `npm run dev:ai` | Workers AI（`@cf/meta/llama-3.3-70b-instruct-fp8-fast`） | 是，先 `npx wrangler login` | 消耗该账号的 Workers AI 额度；超出免费额度会计费 |

`npm run dev` 使用 `wrangler.jsonc` 里的 `offline` 环境（没有 AI 绑定）。启动时 wrangler 会提示 `"ai" exists at the top level, but not on "env.offline"`，这是有意的，可以忽略。

Workers AI 调用失败（未登录、额度用完、模型不可用）时，该份交接物自动回退为模板占位稿，并在审计记录里写明原因，流程不中断。换模型改 `wrangler.jsonc` 的 `AI_MODEL`。

## 测试

```bash
npm test            # vitest + @cloudflare/vitest-plugin，在 workerd 里跑
npm run typecheck
npm run check       # 类型检查 + 测试 + wrangler deploy --dry-run（只打包，不上传）
```

测试覆盖：门禁规则、阶段推进、决定校验；鉴权；从提交想法到 D1 门禁的完整链路；D1 批准后 build 阶段 13 份草稿全部生成；未批准时对外动作被拒、批准后只登记不执行；项目之间互不影响；改方向后重做可行性；Workers AI 返回解析与失败回退；Notion 块转换与分批写入。

## 配置

| 名称 | 类型 | 说明 |
| --- | --- | --- |
| `CEO_TOKEN` | 密钥，必填 | CEO 控制台令牌。本地写在 `.dev.vars`；部署用 `npx wrangler secret put CEO_TOKEN` |
| `LLM_MODE` | 变量 | `workers-ai`（默认）或 `template` |
| `AI_MODEL` | 变量 | Workers AI 模型 ID |
| `NOTION_TOKEN` | 密钥，可选 | Notion 内部集成令牌。不配置就不同步 |
| `NOTION_PARENT_PAGE_ID` | 变量 | Notion「虚拟软件公司」总页 ID，默认已填 `43b5ada3efdd817d8954f6332238820e` |

不要把任何密钥写进仓库。`.dev.vars` 已被 `.gitignore` 忽略。

### 可选：Notion 同步

1. 在 Notion 建一个内部集成，把「虚拟软件公司」总页分享给它。
2. 本地：在 `.dev.vars` 加 `NOTION_TOKEN=...`；部署后：`npx wrangler secret put NOTION_TOKEN`。

配置后，每个想法第一次产出交接物时会在总页下建立「想法名称（slug）」项目页，每份交接物和「CEO 决定记录」作为它的子页面；交接物重做时归档旧页、写入新页。Notion 出错只写审计记录，不影响项目推进。

## 接口

所有接口（除 `/api/health`）都要 `Authorization: Bearer <CEO_TOKEN>`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 运行模式、Notion 是否启用 |
| GET | `/api/projects` | 项目列表 |
| POST | `/api/projects` | 提交想法 `{name, idea, slug?}` |
| GET | `/api/projects/:slug` | 项目状态、交接物、决定、审计、门禁状态 |
| GET | `/api/projects/:slug/export` | 按工作副本目录结构导出全部 Markdown，可复制到资料库 `docs/company/projects/<slug>/` |
| POST | `/api/projects/:slug/decisions` | CEO 决定 `{id, outcome, note, limit?, confirm: slug}` |
| POST | `/api/projects/:slug/regenerate` | 重做某阶段交接物 `{stage, keys?}`，同样受门禁约束 |
| POST | `/api/projects/:slug/actions` | 请求对外动作 `{kind: public_deploy \| ad_spend \| external_quote}`；未批准返回 403，批准也只登记 |

## 代码结构

```text
src/index.ts              Worker 入口：鉴权、REST 接口、静态控制台
src/agents/project.ts     ProjectAgent：一个想法一个实例；协调者派工、岗位生成、决定、对外动作门禁
src/agents/company.ts     CompanyAgent：slug 登记处
src/domain/gates.ts       阶段门禁与 CEO 决定规则（纯函数，单测覆盖）
src/domain/catalog.ts     八个岗位与 18 份交接物的定义、依赖与写作要求
src/domain/render.ts      README / STATUS / CEO 决定记录的渲染
src/llm.ts                Workers AI 调用、提示词、模板回退
src/notion.ts             可选 Notion 同步
templates/                交接物模板原文；改完执行 npm run templates 重新生成 src/templates.generated.ts
public/                   CEO 控制台（原生 HTML/JS）
test/                     测试
```

## 部署（需要 CEO 批准，第一期未部署）

本仓库没有执行过 `wrangler deploy`。部署会在 Cloudflare 账号里创建 Worker 和 Durable Object，属于需要 CEO 拍板的动作。获批后的步骤：

1. CEO 确认部署目标 Cloudflare 账号，以及是否接受 Workers AI 用量计费（Durable Objects 的 SQLite 存储在 Workers 免费计划可用；Workers AI 有每日免费额度，超出部分按量计费）。
2. 决定访问入口。`wrangler.jsonc` 里 `workers_dev` 和 `preview_urls` 都是 `false`，部署后不会自动出现公开的 `*.workers.dev` 地址。建议用自定义域名或路由，并在前面加 Cloudflare Access 只允许 CEO 登录；CEO 令牌是第二道保护。
3. `npx wrangler login`（或使用账号自有的 API Token）。
4. `npx wrangler secret put CEO_TOKEN`，填一个足够长的随机值；需要 Notion 时再 `npx wrangler secret put NOTION_TOKEN`。
5. `npm run check` 通过后执行 `npx wrangler deploy --env=""`（使用带 Workers AI 的顶层配置；不要部署 `offline` 环境）。
6. 在 `wrangler.jsonc` 加上第 2 步确定的 `routes`，或在控制台绑定自定义域名。

回滚：`npx wrangler rollback` 回到上一版本代码；Durable Object 里的数据不随代码回滚。

## 第一期不做什么

- 不为每个想法建 GitHub 产品仓库、不写产品代码、不做 Cloudflare 产品部署。
- 竞品调研和监控不联网，只基于模型知识，所有竞品信息标「待核实」，需要人工按公开来源核对。
- 不自动定时生成周报（避免无人值守地消耗模型额度）；周报在 build 阶段生成一份，可手动重做。
- 不接入支付、广告平台、邮箱，不对外发送任何内容。
