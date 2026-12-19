import type { Handoff, ProjectState } from "./domain/types";
import { base64ToBytes, bytesToBase64, utf8Bytes, utf8ToBase64 } from "./external/bytes";
import { seal } from "./external/seal";

type Fetcher = typeof fetch;

export const CURSOR_API = "https://api.cursor.com";
const GITHUB_API = "https://api.github.com";
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface EngineeringEnv {
  CURSOR_API_KEY?: string;
  GITHUB_TOKEN?: string;
  GITHUB_OWNER?: string;
  COMPANY_REPO?: string;
  CURSOR_MODEL?: string;
}

/** 外部服务报错。message 只含状态码和对方返回的错误说明，不含任何密钥。 */
export class ServiceError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
  }
}

async function errorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { message?: string; error?: string | { message?: string; code?: string }; code?: string };
    const err = typeof body.error === "object" ? body.error : undefined;
    const parts = [err?.code ?? body.code, err?.message ?? (typeof body.error === "string" ? body.error : undefined) ?? body.message];
    return parts.filter(Boolean).join("：").slice(0, 300) || `HTTP ${res.status}`;
  } catch {
    return text.slice(0, 300) || `HTTP ${res.status}`;
  }
}

export interface RepoRef {
  owner: string;
  name: string;
  url: string;
}

/** 只接受 https://github.com/<owner>/<name>，owner 必须是公司账号，且不能是公司系统仓库本身。 */
export function parseProductRepo(raw: string, env: EngineeringEnv): RepoRef {
  const owner = env.GITHUB_OWNER ?? "";
  const m = raw.trim().replace(/\.git$/, "").replace(/\/+$/, "").match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)$/);
  if (!m) throw new ServiceError("仓库地址必须是 https://github.com/<账号>/<仓库名>", 400);
  const [, o, name] = m;
  if (!owner || o.toLowerCase() !== owner.toLowerCase()) {
    throw new ServiceError(`产品仓库必须建在 GitHub 账号 ${owner || "（未配置 GITHUB_OWNER）"} 下`, 400);
  }
  if (!REPO_NAME_RE.test(name)) throw new ServiceError("仓库名不合法", 400);
  if (`${o}/${name}`.toLowerCase() === (env.COMPANY_REPO ?? "").toLowerCase()) {
    throw new ServiceError("产品代码不能写进公司系统仓库，请用本项目独立仓库", 400);
  }
  return { owner: o, name, url: `https://github.com/${o}/${name}` };
}

export function validRepoName(name: string): boolean {
  return REPO_NAME_RE.test(name);
}

/** slug 仓库名被占用时的候选：先 slug，再 slug-app，再 slug-2、slug-3…… */
export function repoNameCandidates(base: string): string[] {
  const names = [base, `${base}-app`];
  for (let i = 2; i <= 20; i++) names.push(`${base}-${i}`);
  return names.filter((name) => validRepoName(name));
}

export class GitHubClient {
  constructor(
    private token: string,
    private fetcher: Fetcher = (input, init) => fetch(input, init),
  ) {}

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    return this.fetcher(`${GITHUB_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "virtual-software-company",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /** 新建私有仓库（带初始 README，保证 main 存在）。同名仓库已存在时拒绝，避免两个项目共用一个仓库。 */
  async createRepo(owner: string, name: string, description: string): Promise<RepoRef> {
    const existing = await this.call("GET", `/repos/${owner}/${name}`);
    if (existing.ok) throw new ServiceError(`仓库 ${owner}/${name} 已存在；请换一个仓库名，或由 CEO 指定该仓库`, 409);
    if (existing.status !== 404) throw new ServiceError(`GitHub 查询仓库失败（${existing.status}）：${await errorDetail(existing)}`, 502);

    const account = await this.call("GET", `/users/${owner}`);
    if (!account.ok) throw new ServiceError(`GitHub 查询账号 ${owner} 失败（${account.status}）：${await errorDetail(account)}`, 502);
    const { type } = (await account.json()) as { type?: string };
    let path = "/user/repos";
    if (type === "Organization") {
      path = `/orgs/${owner}/repos`;
    } else {
      const me = await this.call("GET", "/user");
      if (!me.ok) throw new ServiceError(`GITHUB_TOKEN 无效（${me.status}）：${await errorDetail(me)}`, 502);
      const { login } = (await me.json()) as { login?: string };
      if (login?.toLowerCase() !== owner.toLowerCase()) {
        throw new ServiceError(`GITHUB_TOKEN 属于 ${login ?? "未知账号"}，不能在 ${owner} 名下建仓`, 502);
      }
    }
    const res = await this.call("POST", path, { name, description: description.slice(0, 300), private: true, auto_init: true });
    if (!res.ok) throw new ServiceError(`GitHub 建仓失败（${res.status}）：${await errorDetail(res)}`, 502);
    const repo = (await res.json()) as { html_url: string; name: string; owner: { login: string } };
    return { owner: repo.owner.login, name: repo.name, url: repo.html_url };
  }

  async getPull(owner: string, name: string, number: number): Promise<PullInfo> {
    const res = await this.call("GET", `/repos/${owner}/${name}/pulls/${number}`);
    if (!res.ok) throw new ServiceError(`GitHub 查询 PR 失败（${res.status}）：${await errorDetail(res)}`, 502);
    const pr = (await res.json()) as { state: string; merged: boolean; head: { sha: string } };
    return { state: pr.state, merged: pr.merged, headSha: pr.head.sha };
  }

  async ci(owner: string, name: string, sha: string): Promise<CiVerdict> {
    const res = await this.call("GET", `/repos/${owner}/${name}/commits/${sha}/check-runs?per_page=100`);
    if (!res.ok) throw new ServiceError(`GitHub 查询 CI 失败（${res.status}）：${await errorDetail(res)}`, 502);
    const { check_runs } = (await res.json()) as { check_runs: { name: string; status: string; conclusion: string | null }[] };
    return ciVerdict(check_runs);
  }

  /** squash 合并；带上 sha，保证合并的正是 CI 检查过的那次提交。 */
  async merge(owner: string, name: string, number: number, sha: string, title: string): Promise<void> {
    const res = await this.call("PUT", `/repos/${owner}/${name}/pulls/${number}/merge`, {
      merge_method: "squash",
      sha,
      commit_title: title.slice(0, 200),
    });
    if (!res.ok) throw new ServiceError(`GitHub 合并 PR 失败（${res.status}）：${await errorDetail(res)}`, 502);
  }

  async getRepo(owner: string, name: string): Promise<{ defaultBranch: string }> {
    const res = await this.call("GET", `/repos/${owner}/${name}`);
    if (res.status === 404) {
      throw new ServiceError(`GitHub 找不到仓库 ${owner}/${name}（404）。请使用项目记录的仓库地址，不要用 slug 拼仓库名`, 502);
    }
    if (!res.ok) throw new ServiceError(`GitHub 查询仓库 ${owner}/${name} 失败（${res.status}）：${await errorDetail(res)}`, 502);
    const repo = (await res.json()) as { default_branch?: string; permissions?: { push?: boolean } };
    if (repo.permissions && repo.permissions.push === false) {
      throw new ServiceError(`GITHUB_TOKEN 对 ${owner}/${name} 没有写权限`, 502);
    }
    return { defaultBranch: repo.default_branch || "main" };
  }

  async getCommitSha(owner: string, name: string, ref: string): Promise<string> {
    const res = await this.call("GET", `/repos/${owner}/${name}/commits/${encodeURIComponent(ref)}`);
    if (!res.ok) throw new ServiceError(`GitHub 查询提交失败（${res.status}）：${await errorDetail(res)}`, 502);
    const commit = (await res.json()) as { sha: string };
    return commit.sha;
  }

  async getFile(owner: string, name: string, path: string): Promise<{ sha: string; content: string } | null> {
    const res = await this.call("GET", `/repos/${owner}/${name}/contents/${encodeURI(path)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new ServiceError(`GitHub 读取 ${owner}/${name}/${path} 失败（${res.status}）：${await errorDetail(res)}`, 502);
    const file = (await res.json()) as { sha: string; content?: string; encoding?: string };
    const raw = (file.content ?? "").replace(/\n/g, "");
    const content = file.encoding === "base64" ? new TextDecoder().decode(base64ToBytes(raw)) : raw;
    return { sha: file.sha, content };
  }

  async getFileBytes(owner: string, name: string, path: string): Promise<{ sha: string; bytes: Uint8Array } | null> {
    const res = await this.call("GET", `/repos/${owner}/${name}/contents/${encodeURI(path)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new ServiceError(`GitHub 读取 ${owner}/${name}/${path} 失败（${res.status}）：${await errorDetail(res)}`, 502);
    const file = (await res.json()) as { sha: string; content?: string; encoding?: string };
    const raw = (file.content ?? "").replace(/\n/g, "");
    const bytes = file.encoding === "base64" ? base64ToBytes(raw) : utf8Bytes(raw);
    return { sha: file.sha, bytes };
  }

  async listTree(owner: string, name: string, ref: string): Promise<{ path: string; type: string }[]> {
    const res = await this.call("GET", `/repos/${owner}/${name}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    if (!res.ok) throw new ServiceError(`GitHub 列出 ${owner}/${name} 文件失败（${res.status}）：${await errorDetail(res)}`, 502);
    const body = (await res.json()) as { tree?: { path?: string; type?: string }[]; truncated?: boolean };
    if (body.truncated) throw new ServiceError(`GitHub 仓库 ${owner}/${name} 文件过多，无法一次列出`, 502);
    return (body.tree ?? []).filter((item) => item.path && item.type).map((item) => ({ path: item.path!, type: item.type! }));
  }

  async putFile(owner: string, name: string, path: string, content: string, message: string, sha?: string): Promise<void> {
    const body: Record<string, string> = {
      message,
      content: utf8ToBase64(content),
    };
    if (sha) body.sha = sha;
    const res = await this.call("PUT", `/repos/${owner}/${name}/contents/${path}`, body);
    if (!res.ok) {
      throw new ServiceError(`GitHub 写入 ${owner}/${name}/${path} 失败（${res.status}）：${await errorDetail(res)}`, 502);
    }
  }

  async putSecret(owner: string, name: string, secretName: string, secretValue: string): Promise<void> {
    const keyRes = await this.call("GET", `/repos/${owner}/${name}/actions/secrets/public-key`);
    if (!keyRes.ok) throw new ServiceError(`GitHub 读取 Actions 公钥失败（${keyRes.status}）：${await errorDetail(keyRes)}`, 502);
    const { key, key_id } = (await keyRes.json()) as { key: string; key_id: string };
    const encrypted = bytesToBase64(seal(utf8Bytes(secretValue), base64ToBytes(key)));
    const res = await this.call("PUT", `/repos/${owner}/${name}/actions/secrets/${secretName}`, {
      encrypted_value: encrypted,
      key_id,
    });
    if (!res.ok) throw new ServiceError(`GitHub 写入 Actions 密钥 ${secretName} 失败（${res.status}）：${await errorDetail(res)}`, 502);
  }

  async dispatchWorkflow(owner: string, name: string, workflowFile: string, ref: string): Promise<void> {
    const res = await this.call("POST", `/repos/${owner}/${name}/actions/workflows/${workflowFile}/dispatches`, { ref });
    if (!res.ok) throw new ServiceError(`GitHub 触发部署工作流失败（${res.status}）：${await errorDetail(res)}`, 502);
  }

  async latestWorkflowRun(
    owner: string,
    name: string,
    workflowFile: string,
  ): Promise<{ id: number; status: string; conclusion: string | null; htmlUrl: string } | null> {
    const res = await this.call(
      "GET",
      `/repos/${owner}/${name}/actions/workflows/${workflowFile}/runs?event=workflow_dispatch&per_page=1`,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new ServiceError(`GitHub 查询部署工作流失败（${res.status}）：${await errorDetail(res)}`, 502);
    const body = (await res.json()) as {
      workflow_runs: { id: number; status: string; conclusion: string | null; html_url: string }[];
    };
    const run = body.workflow_runs[0];
    return run ? { id: run.id, status: run.status, conclusion: run.conclusion, htmlUrl: run.html_url } : null;
  }
}

export interface PullInfo {
  state: string;
  merged: boolean;
  headSha: string;
}

export type CiVerdict = { state: "pending" } | { state: "passed" } | { state: "failed"; failures: string[] };

const CI_OK = new Set(["success", "neutral", "skipped"]);

/** 汇总一个提交的 GitHub 检查结果。没有任何检查时视为还在等待。 */
export function ciVerdict(runs: { name: string; status: string; conclusion: string | null }[]): CiVerdict {
  if (!runs.length || runs.some((r) => r.status !== "completed")) return { state: "pending" };
  const failures = runs.filter((r) => !CI_OK.has(r.conclusion ?? "")).map((r) => `${r.name}：${r.conclusion}`);
  return failures.length ? { state: "failed", failures } : { state: "passed" };
}

export function parsePullUrl(url: string): { owner: string; name: string; number: number } | null {
  const m = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/);
  return m ? { owner: m[1], name: m[2], number: Number(m[3]) } : null;
}

export interface CursorRun {
  id: string;
  status: string;
  result?: string;
  git?: { branches?: { repoUrl: string; branch?: string; prUrl?: string }[] };
}

export interface CursorAgent {
  id: string;
  url?: string;
  status: string;
  latestRunId?: string;
}

export const CURSOR_ACTIVE = new Set(["CREATING", "RUNNING", "WAITING_FOR_BACKGROUND_WORK"]);

export class CursorClient {
  constructor(
    private apiKey: string,
    private fetcher: Fetcher = (input, init) => fetch(input, init),
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetcher(`${CURSOR_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return (await res.json()) as T;
    const detail = await errorDetail(res);
    const hint =
      res.status === 401
        ? "CURSOR_API_KEY 无效或缺少 agent 权限"
        : res.status === 403
          ? "Cursor 套餐或权限不允许使用 Cloud Agents"
          : res.status === 404 || res.status === 400
            ? "Cursor 无法使用该仓库（检查 Cursor 的 GitHub 集成是否覆盖这个仓库）"
            : "Cursor API 调用失败";
    throw new ServiceError(`${hint}（${res.status}）：${detail}`, res.status === 429 ? 429 : 502);
  }

  createAgent(input: { name: string; prompt: string; repoUrl: string; model?: string }) {
    return this.call<{ agent: CursorAgent; run: CursorRun }>("POST", "/v1/agents", {
      name: input.name.slice(0, 100),
      prompt: { text: input.prompt },
      ...(input.model ? { model: { id: input.model } } : {}),
      repos: [{ url: input.repoUrl, startingRef: "main" }],
      autoCreatePR: true,
    });
  }

  /** 退回研发：在同一个 agent 上追加一轮。 */
  followUp(agentId: string, prompt: string) {
    return this.call<{ run: CursorRun }>("POST", `/v1/agents/${encodeURIComponent(agentId)}/runs`, { prompt: { text: prompt } });
  }

  getAgent(id: string) {
    return this.call<CursorAgent>("GET", `/v1/agents/${encodeURIComponent(id)}`);
  }

  getRun(agentId: string, runId: string) {
    return this.call<CursorRun>("GET", `/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`);
  }
}

function section(handoffs: Map<string, Handoff>, key: string, title: string): string {
  const h = handoffs.get(key);
  return `## ${title}\n\n${h ? h.content.slice(0, 6000) : "（缺失）"}`;
}

/** 交给 Cursor 研发 agent 的任务书：只做本项目、最小可用、不公开上线、不碰密钥。 */
export function buildEngineeringPrompt(project: Pick<ProjectState, "slug" | "name" | "idea">, handoffs: Handoff[]): string {
  const byKey = new Map(handoffs.map((h) => [h.key, h]));
  return `你是虚拟软件公司的研发。CEO 已批准开发本项目（D1「做」）。请在这个仓库里写出第一期最小可用产品并提交。

# 项目

- slug：${project.slug}
- 想法名称：${project.name}
- CEO 想法原文：${project.idea}

# 技术要求

1. Cloudflare Worker，TypeScript，用 wrangler 4。wrangler.jsonc 的 name 用 \`${project.slug}\`，compatibility_date 用今天或更早的日期，开启 nodejs_compat。
2. 模型用 Workers AI 绑定（binding 名 AI），模型名放在 vars 的 AI_MODEL，默认 @cf/meta/llama-3.3-70b-instruct-fp8-fast。模型调用失败时给用户友好的中文提示，不要崩溃。
3. 自带一个简单的中文网页（静态资源放 public/），能完成需求里的主路径；服务端接口放在 /api/ 下。
4. 内部预览口令：所有 /api/ 接口要求请求带 ACCESS_TOKEN（Worker secret，比较时用常数时间比较）。没有配置 ACCESS_TOKEN 时一律拒绝，保证上线前只有内部人员能用。网页提供输入口令的地方，口令只存在 sessionStorage。当环境变量 PUBLIC_ACCESS 为 true 时，视为已公开上线，不再要求 ACCESS_TOKEN。
5. wrangler.jsonc 里 workers_dev 设为 true、preview_urls 设为 false；这只用于内部预览，公开上线要等 CEO 批准。
6. 写 vitest 测试（@cloudflare/vitest-plugin 或纯单元测试均可），覆盖需求里的验收编号，测试里不要真的调用 Workers AI。package.json 提供 npm test、npm run typecheck。
7. README.md 用中文写：这是什么、本地运行、测试、如何部署到内部预览（npx wrangler deploy，以及 npx wrangler secret put ACCESS_TOKEN）、哪些事必须等 CEO 批准。
8. 加一个 GitHub Actions CI，跑 typecheck 和测试。

# 禁止

- 不要把任何密钥、令牌写进仓库；环境变量只写名称。
- 不要执行 wrangler deploy 或任何部署，不要花钱，不要对外发信、报价或收款。
- 不要在产品文案里把它说成已经公开上线，也不要承诺需求里没有的能力。
- 只做本项目，不要引用或修改其他仓库。

# 交付

- 在新分支提交，并开 PR 到 main。PR 的 CI 通过后会由公司研发流程自动合并，然后交测试岗实测；不要自己合并。PR 描述用中文，逐条写清每个验收编号对应的实现和测试，以及还没做的部分。
- 最后的回复用中文简要说明完成了什么、怎么测试、有哪些已知问题。

# 本项目已有的交接物（Workers AI 草稿，供参考；与 CEO 想法原文冲突时以原文为准）

${section(byKey, "idea-card", "想法卡")}

${section(byKey, "requirements-acceptance", "第一期需求与验收")}

${section(byKey, "engineering-delivery", "研发计划与交付说明")}
`;
}

/** 退回研发修复的任务书：CI 失败的 PR 还没合并，在原分支修；测试不通过时代码已在 main 上，要从最新 main 开新 PR。 */
export function buildFixPrompt(kind: "ci" | "qa" | "production", detail: string): string {
  const what =
    kind === "ci"
      ? `PR 的 CI 没有通过：\n${detail}`
      : kind === "production"
        ? `公开上线后发现生产问题，测试和运维已登记：\n${detail}`
        : `测试岗按验收清单实测不通过，测试说明：\n${detail}`;
  return `${what}

请修复：
1. ${kind === "ci" ? "在原来的 PR 分支上修复并推送，PR 会自动更新；不要另开 PR。" : "上一版已合并进 main。先拉取最新的 main，在新分支上修复，并开新的 PR 到 main。"}
2. 修复要覆盖上面每一条问题，并补上能复现问题的测试。
3. 仍然遵守最初的全部要求：不写密钥、不部署、不自己合并、不说成已公开上线。
4. 最后用中文说明改了什么、怎么验证。`;
}
