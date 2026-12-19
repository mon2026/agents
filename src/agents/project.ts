import { Agent, getAgentByName } from "agents";
import { HANDOFF_BY_KEY, ROLES, handoffsForStage, type HandoffDef } from "../domain/catalog";
import {
  GateError,
  assertCanGenerate,
  checkExternalAction,
  pendingCeoDecisions,
  stageAfterDecision,
  stageAfterHandoffs,
  validateDecision,
  type DecisionInput,
  type ExternalActionCheck,
} from "../domain/gates";
import { banner, renderDecisions, renderReadme, renderStatus, shanghaiDate } from "../domain/render";
import {
  EXTERNAL_ACTION_TITLES,
  type AuditEntry,
  type Decision,
  type ExternalActionKind,
  type Handoff,
  type ProjectState,
  type RoleId,
  type Stage,
} from "../domain/types";
import { generateHandoff } from "../llm";
import { NotionClient, notionEnabled } from "../notion";

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

function fail(err: unknown): { ok: false; status: number; error: string } {
  if (err instanceof GateError) return { ok: false, status: err.status, error: err.message };
  return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
}

type HandoffRow = {
  key: string;
  role: string;
  title: string;
  path: string;
  content: string;
  source: string;
  updated_at: string;
  notion_page_id: string | null;
};

const DECISIONS_NOTION_KEY = "notion:decisions";

type GenerationStage = "intake" | "feasibility" | "build";

export interface ProjectSnapshot {
  project: ProjectState;
  handoffs: Handoff[];
  decisions: Decision[];
  audit: AuditEntry[];
  pending: string[];
  externalActions: Record<ExternalActionKind, ExternalActionCheck>;
  workspace: Record<string, string>;
}

const EMPTY: ProjectState = {
  slug: "",
  name: "",
  idea: "",
  stage: "intake",
  createdAt: "",
  updatedAt: "",
  job: "idle",
  jobLabel: null,
  lastError: null,
  testVerdict: "未测试",
  notionPageId: null,
};

/**
 * 一个想法 = 一个 ProjectAgent 实例（实例名就是 slug）。
 * 状态、交接物、CEO 决定、审计记录都只存在这个实例自己的 SQLite 里，互不混用。
 */
export class ProjectAgent extends Agent<Env, ProjectState> {
  initialState = EMPTY;

  async onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS handoffs (
      key TEXT PRIMARY KEY, role TEXT NOT NULL, title TEXT NOT NULL, path TEXT NOT NULL,
      content TEXT NOT NULL, source TEXT NOT NULL, updated_at TEXT NOT NULL, notion_page_id TEXT
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS decisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`;
    this.sql`CREATE TABLE IF NOT EXISTS audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
      event TEXT NOT NULL, detail TEXT
    )`;
  }

  /** 客户端连接不得改状态；所有变化走服务端方法并经过门禁。 */
  validateStateChange(_next: ProjectState, source: unknown): void {
    if (source !== "server") throw new Error("项目状态只能由服务端修改");
  }

  // ---------- 读 ----------

  private handoffs(): Handoff[] {
    return this.sql<HandoffRow>`SELECT * FROM handoffs`.map((r) => ({
      key: r.key,
      role: r.role as RoleId,
      title: r.title,
      path: r.path,
      content: r.content,
      source: r.source as Handoff["source"],
      updatedAt: r.updated_at,
      notionPageId: r.notion_page_id,
    }));
  }

  private present(): Set<string> {
    return new Set(this.sql<{ key: string }>`SELECT key FROM handoffs`.map((r) => r.key));
  }

  private decisions(): Decision[] {
    return this.sql<{ body: string }>`SELECT body FROM decisions ORDER BY seq`.map(
      (r) => JSON.parse(r.body) as Decision,
    );
  }

  private auditLog(): AuditEntry[] {
    return this.sql<{ at: string; actor: string; event: string; detail: string | null }>`
      SELECT at, actor, event, detail FROM audit ORDER BY seq DESC LIMIT 200`.map((r) => ({
      at: r.at,
      actor: r.actor as AuditEntry["actor"],
      event: r.event,
      detail: r.detail ?? undefined,
    }));
  }

  snapshot(): Result<ProjectSnapshot> {
    if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
    const project = this.state;
    const decisions = this.decisions();
    const present = this.present();
    const handoffs = this.handoffs();
    const kinds: ExternalActionKind[] = ["public_deploy", "ad_spend", "external_quote"];
    const workspace: Record<string, string> = {
      "README.md": renderReadme(project),
      "STATUS.md": renderStatus(project, present, decisions),
      "decisions/ceo-decisions.md": renderDecisions(project, decisions),
    };
    for (const h of handoffs) workspace[h.path] = h.content;
    return {
      ok: true,
      value: {
        project,
        handoffs,
        decisions,
        audit: this.auditLog(),
        pending: pendingCeoDecisions(project.stage, present, decisions),
        externalActions: Object.fromEntries(
          kinds.map((k) => [k, checkExternalAction(project, decisions, k)]),
        ) as Record<ExternalActionKind, ExternalActionCheck>,
        workspace,
      },
    };
  }

  // ---------- 写 ----------

  private log(actor: AuditEntry["actor"], event: string, detail?: string) {
    this.sql`INSERT INTO audit (at, actor, event, detail)
      VALUES (${new Date().toISOString()}, ${actor}, ${event}, ${detail ?? null})`;
  }

  private patch(p: Partial<ProjectState>) {
    this.setState({ ...this.state, ...p, updatedAt: new Date().toISOString() });
  }

  private async setStage(stage: Stage, actor: AuditEntry["actor"], why: string) {
    if (stage === this.state.stage) return;
    const from = this.state.stage;
    this.patch({ stage });
    this.log(actor, `阶段 ${from} → ${stage}`, why);
    const hq = await this.hq();
    await hq.updateStage(this.state.slug, stage, this.state.updatedAt);
  }

  private hq() {
    return getAgentByName(this.env.CompanyAgent, "hq");
  }

  async init(input: { slug: string; name: string; idea: string }): Promise<Result<ProjectState>> {
    if (this.state.slug) return { ok: false, status: 409, error: "该 slug 已有项目" };
    const now = new Date().toISOString();
    this.setState({ ...EMPTY, ...input, createdAt: now, updatedAt: now });
    this.log("ceo", "提交想法", input.idea);
    this.log("coordinator", "登记独立项目", `slug=${input.slug}；GitHub、Cloudflare 待建；Notion ${notionEnabled(this.env) ? "将同步" : "未配置"}`);
    await this.dispatch("intake");
    return { ok: true, value: this.state };
  }

  /** 协调者派工：门禁通过才入队；队列执行时会再检查一次。 */
  private async dispatch(stage: GenerationStage, keys?: string[]) {
    assertCanGenerate(this.state, this.decisions(), stage);
    const label = keys?.length
      ? keys.map((k) => HANDOFF_BY_KEY.get(k)?.title ?? k).join("、")
      : `${stage} 阶段全部岗位`;
    this.patch({ job: "running", jobLabel: label, lastError: null });
    this.log("coordinator", "派工", label);
    await this.queue("runRoles", { stage, keys: keys ?? null });
  }

  async runRoles(payload: { stage: GenerationStage; keys: string[] | null }) {
    try {
      assertCanGenerate(this.state, this.decisions(), payload.stage);
      const defs = handoffsForStage(payload.stage).filter(
        (d) => !payload.keys || payload.keys.includes(d.key),
      );
      for (const def of defs) await this.produce(def);

      const next = stageAfterHandoffs(this.state.stage, this.present());
      if (next !== this.state.stage) {
        await this.setStage(next, "coordinator", "本阶段交接物已齐");
        if (next === "feasibility") {
          this.patch({ jobLabel: "feasibility 阶段全部岗位" });
          this.log("coordinator", "派工", "feasibility 阶段全部岗位");
          await this.queue("runRoles", { stage: "feasibility", keys: null });
          return;
        }
      }
      this.patch({ job: "idle", jobLabel: null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.patch({ job: "error", jobLabel: null, lastError: msg });
      this.log("coordinator", "派工失败", msg);
    }
  }

  private async produce(def: HandoffDef) {
    this.patch({ jobLabel: `${ROLES[def.role].title}：${def.title}` });
    const all = new Map(this.handoffs().map((h) => [h.key, h]));
    const decisions = this.decisions();
    const gen = await generateHandoff(this.env, def, {
      slug: this.state.slug,
      name: this.state.name,
      idea: this.state.idea,
      date: shanghaiDate(),
      ceoNotes: decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`),
      previous: def.dependsOn
        .map((k) => all.get(k))
        .filter((h): h is Handoff => Boolean(h))
        .map((h) => ({ title: h.title, content: h.content })),
    });
    const content = banner(this.state, { role: def.role, source: gen.source }) + gen.content;
    const now = new Date().toISOString();
    const old = all.get(def.key);
    this.sql`INSERT INTO handoffs (key, role, title, path, content, source, updated_at, notion_page_id)
      VALUES (${def.key}, ${def.role}, ${def.title}, ${def.path}, ${content}, ${gen.source}, ${now}, ${old?.notionPageId ?? null})
      ON CONFLICT(key) DO UPDATE SET content = excluded.content, source = excluded.source, updated_at = excluded.updated_at`;
    this.log(def.role, `交出${def.title}`, gen.warning ? `回退为模板：${gen.warning}` : `生成方式：${gen.source}`);
    await this.syncToNotion(def.key, def.title, content, old?.notionPageId ?? null);
  }

  private async ensureNotionProjectPage(client: NotionClient): Promise<string> {
    if (this.state.notionPageId) return this.state.notionPageId;
    const id = await client.createPage(
      this.env.NOTION_PARENT_PAGE_ID!,
      `${this.state.name}（${this.state.slug}）`,
      renderReadme(this.state),
    );
    this.patch({ notionPageId: id });
    this.log("coordinator", "已建立 Notion 项目页", id);
    return id;
  }

  private async syncToNotion(key: string, title: string, content: string, oldPageId: string | null) {
    if (!notionEnabled(this.env)) return;
    try {
      const client = new NotionClient(this.env.NOTION_TOKEN!);
      const parent = await this.ensureNotionProjectPage(client);
      const pageId = await client.replacePage(parent, oldPageId, title, content);
      if (key === DECISIONS_NOTION_KEY) {
        this.sql`INSERT INTO meta (key, value) VALUES (${key}, ${pageId})
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
      } else {
        this.sql`UPDATE handoffs SET notion_page_id = ${pageId} WHERE key = ${key}`;
      }
    } catch (err) {
      this.log("coordinator", "Notion 同步失败（不影响项目推进）", err instanceof Error ? err.message : String(err));
    }
  }

  async syncDecisionsToNotion() {
    const meta = this.sql<{ value: string | null }>`SELECT value FROM meta WHERE key = ${DECISIONS_NOTION_KEY}`;
    await this.syncToNotion(
      DECISIONS_NOTION_KEY,
      "CEO 决定记录",
      renderDecisions(this.state, this.decisions()),
      meta[0]?.value ?? null,
    );
  }

  /** CEO 在控制台作出的决定。只有这里能改变门禁结果。 */
  async decide(input: DecisionInput): Promise<Result<ProjectState>> {
    try {
      if (this.state.job === "running") throw new GateError("岗位还在工作，请等本轮交接物完成后再决定", 409);
      validateDecision(this.state, this.present(), input);
      const decision: Decision = {
        id: input.id,
        outcome: input.outcome,
        note: input.note.trim(),
        limit: input.limit?.trim() || undefined,
        decidedAt: new Date().toISOString(),
        recordedBy: "ceo-console",
      };
      this.sql`INSERT INTO decisions (body) VALUES (${JSON.stringify(decision)})`;
      this.log("ceo", `决定 ${decision.id}：${decision.outcome}`, decision.note);

      const next = stageAfterDecision(this.state.stage, input);
      await this.setStage(next, "ceo", `${decision.id} ${decision.outcome}`);
      if (next === "build" && input.id === "D1") await this.dispatch("build");
      if (notionEnabled(this.env)) await this.queue("syncDecisionsToNotion", {});
      return { ok: true, value: this.state };
    } catch (err) {
      return fail(err);
    }
  }

  /** 重新生成某阶段（或某几份）交接物，例如 CEO 选择「改方向」之后。 */
  async regenerate(input: { stage: GenerationStage; keys?: string[] }): Promise<Result<ProjectState>> {
    try {
      if (this.state.job === "running") throw new GateError("岗位还在工作，请稍后", 409);
      const valid = new Set(handoffsForStage(input.stage).map((d) => d.key));
      const keys = input.keys?.filter((k) => valid.has(k));
      if (input.keys && !keys?.length) throw new GateError("没有可重做的交接物", 400);
      await this.dispatch(input.stage, keys);
      return { ok: true, value: this.state };
    } catch (err) {
      return fail(err);
    }
  }

  /**
   * 对外动作入口。门禁不通过就拒绝；通过也只登记执行请求，系统本身不部署、不花钱、不发信、不报价。
   */
  requestExternalAction(input: { kind: ExternalActionKind; note?: string }): Result<{ check: ExternalActionCheck; executed: false; message: string }> {
    const check = checkExternalAction(this.state, this.decisions(), input.kind);
    const title = EXTERNAL_ACTION_TITLES[input.kind] ?? input.kind;
    if (!check.allowed) {
      this.log("coordinator", `拒绝对外动作：${title}`, check.reason);
      return { ok: false, status: 403, error: check.reason };
    }
    const message = `已登记「${title}」执行请求。系统不会自动执行，请由 CEO 或获授权的人在真实账号中手动操作，并把结果记回本项目。`;
    this.log("coordinator", `登记对外动作：${title}`, `${check.reason}；${input.note ?? ""}`);
    return { ok: true, value: { check, executed: false, message } };
  }
}
