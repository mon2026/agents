import { Agent, getAgentByName } from "agents";
import { HANDOFFS, HANDOFF_BY_KEY, handoffsForStage, roleTitle, type HandoffDef } from "../domain/catalog";
import {
  GateError,
  assertCanGenerate,
  assertCanStartEngineering,
  MAX_EXTERNAL_RETRIES,
  canAutoFixExternal,
  checkExternalAction,
  isApproved,
  pendingCeoDecisions,
  pendingContext,
  stageAfterDecision,
  stageAfterHandoffs,
  validateDecision,
  type DecisionInput,
  type ExternalActionCheck,
} from "../domain/gates";
import { banner, renderDecisions, renderExecutions, renderReadme, renderStatus, shanghaiDate } from "../domain/render";
import {
  DECISION_OUTCOMES,
  DECISION_TITLES,
  EMPTY_ENGINEERING,
  externalActionTitle,
  isExternalActionKind,
  type AgentIntent,
  type AuditEntry,
  type Decision,
  type DecisionId,
  type EngineeringState,
  type ExternalActionKind,
  type Handoff,
  type InvocationStatus,
  type ProjectState,
  type RoleId,
  type Stage,
  type WorkerInvocation,
} from "../domain/types";
import { replyToCeo, reportToCeo, type CeoReport, type ChatMessage } from "../harness/main";
import { classifyCeoMessage, extractActionableIntents } from "../harness/intent";
import {
  escapeTelegramHtml,
  markdownToTelegramHtml,
  sendTelegramMessage,
  telegramNoticeHtml,
} from "../external/telegram";
import { composeMainReply, decidePlanner, decideWorker } from "../harness/llm-decide";
import {
  describeHarness,
  explainPlan,
  type HarnessView,
  type PlannerDecisionRecord,
  type PlannerInput,
  type PlannerReasoning,
} from "../harness/planner";
import { workerById, workerTitle } from "../harness/registry";
import {
  CURSOR_ACTIVE,
  CursorClient,
  GitHubClient,
  ServiceError,
  buildEngineeringPrompt,
  buildFixPrompt,
  parsePullUrl,
  parseProductRepo,
  repoNameCandidates,
  validRepoName,
  type CursorRun,
  type RepoRef,
} from "../engineering";
import {
  EMPTY_EXECUTION,
  executeAdSpend,
  executeExternalQuote,
  isWorkflowWriteDenied,
  pollPublicDeploy,
  startPublicDeploy,
  type ExternalExecution,
} from "../external";
import { generateHandoff } from "../llm";
import {
  SOCIAL_CHANNELS,
  migrateSocialState,
  selectSocialChannels,
  socialChannelByActionKind,
  socialChannelByDecision,
  type SocialState,
} from "../external/social-channels";
import { NotionClient, notionEnabled } from "../notion";

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

function fail(err: unknown): { ok: false; status: number; error: string } {
  if (err instanceof GateError || err instanceof ServiceError) return { ok: false, status: err.status, error: err.message };
  return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
}

/** 对外动作由哪个岗位执行；社媒发帖（任意渠道）都归市场与社交媒体运营。 */
function workerRoleForAction(kind: ExternalActionKind): RoleId {
  if (kind === "public_deploy") return "ops";
  if (kind === "ad_spend") return "growth";
  if (kind === "external_quote") return "sales";
  return "marketing";
}

/** 对外动作对应哪个 CEO 门禁决定（用于执行前决策的上下文事实）。 */
function decisionForAction(kind: ExternalActionKind): string {
  if (kind === "public_deploy") return "D2（公开上线）";
  if (kind === "ad_spend") return "D3（花钱投放）";
  if (kind === "external_quote") return "D4（对外报价收款）";
  const channel = SOCIAL_CHANNELS.find((c) => c.actionKind === kind);
  return channel ? `${channel.decisionId}（${channel.name}发帖）` : "";
}

type HandoffRow = {
  key: string;
  role: string;
  title: string;
  path: string;
  content: string;
  source: string;
  model: string | null;
  updated_at: string;
  notion_page_id: string | null;
};

const DECISIONS_NOTION_KEY = "notion:decisions";
const ENGINEERING_KEY = "engineering";
const EXTERNAL_KEY = "external-executions";
const SOCIAL_KEY = "social";
const POLL_SECONDS = 120;
const DEPLOY_POLL_SECONDS = 30;
const MAX_DEPLOY_POLLS = 40;
/** 约 6 小时后仍未结束就停止轮询，转为失败，由 CEO 去 Cursor 查看。 */
const MAX_POLLS = 180;
/** CI 失败或测试不通过时自动退回研发的最多次数。 */
const MAX_FIX_ROUNDS = 3;
/** Cursor 运行非正常结束后自动回炉的最多次数。 */
const MAX_ENGINEERING_RETRIES = 3;
/** 公开上线后的生产问题最多退回研发两次，仍不能解决就停下来等 CEO。 */
const MAX_PRODUCTION_FIX_ROUNDS = 2;
const CURSOR_FAILED = new Set(["CANCELLED", "ERROR", "FAILED", "EXPIRED"]);
const MAX_CHAT = 2000;
const MAX_MESSAGES = 200;
const MAX_TRACE = 200;

type GenerationStage = "intake" | "feasibility" | "build" | "operate";

export interface ProjectSnapshot {
  project: ProjectState;
  handoffs: Handoff[];
  decisions: Decision[];
  audit: AuditEntry[];
  pending: string[];
  externalActions: Record<string, ExternalActionCheck>;
  engineering: EngineeringState;
  executions: Record<string, ExternalExecution>;
  social: SocialState;
  /** 各社媒渠道的开启与配置状态。 */
  socialChannels: {
    id: string;
    name: string;
    decisionId: string;
    decisionTitle: string;
    actionKind: string;
    actionTitle: string;
    enabled: boolean;
    configured: boolean;
    draftReady: boolean;
  }[];
  /** 决定目录（含渠道门禁），控制台渲染拍板卡用。 */
  decisionCatalog: Record<string, { title: string; outcomes: readonly string[] }>;
  /** Planner 意图队列：agent 产生的新意图从登记到完成的全程。 */
  intents: AgentIntent[];
  workspace: Record<string, string>;
  harness: HarnessView;
  ceoReport: CeoReport;
  messages: ChatMessage[];
  plannerReasoning: PlannerReasoning;
  plannerHistory: PlannerDecisionRecord[];
  invocations: WorkerInvocation[];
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
  currentWorker: null,
  testVerdict: "未测试",
  notionPageId: null,
  telegramPendingKey: null,
  socialChannels: null,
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
    const cols = this.sql<{ name: string }>`PRAGMA table_info(handoffs)`.map((c) => c.name);
    if (!cols.includes("model")) this.sql`ALTER TABLE handoffs ADD COLUMN model TEXT`;
    this.sql`CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS planner_decisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, body TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS intents (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, from_actor TEXT NOT NULL,
      kind TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS invocations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
      worker_id TEXT NOT NULL, worker_title TEXT NOT NULL, task TEXT NOT NULL,
      input TEXT NOT NULL, output TEXT, status TEXT NOT NULL, error TEXT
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
      model: r.model,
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

  private engineering(): EngineeringState {
    const row = this.sql<{ value: string | null }>`SELECT value FROM meta WHERE key = ${ENGINEERING_KEY}`;
    return row[0]?.value ? { ...EMPTY_ENGINEERING, ...(JSON.parse(row[0].value) as Partial<EngineeringState>) } : { ...EMPTY_ENGINEERING };
  }

  private executions(): Record<string, ExternalExecution> {
    const empty: Record<string, ExternalExecution> = {
      public_deploy: EMPTY_EXECUTION("public_deploy"),
      ad_spend: EMPTY_EXECUTION("ad_spend"),
      external_quote: EMPTY_EXECUTION("external_quote"),
      ...Object.fromEntries(SOCIAL_CHANNELS.map((c) => [c.actionKind, EMPTY_EXECUTION(c.actionKind)])),
    };
    const row = this.sql<{ value: string | null }>`SELECT value FROM meta WHERE key = ${EXTERNAL_KEY}`;
    if (!row[0]?.value) return empty;
    const stored = JSON.parse(row[0].value) as Record<string, ExternalExecution>;
    // 兼容旧数据：推特发帖原来存成 social_post，迁移成 social_post:x。
    if (stored.social_post && !stored["social_post:x"]) stored["social_post:x"] = { ...stored.social_post, kind: "social_post:x" };
    delete stored.social_post;
    return { ...empty, ...stored };
  }

  private saveExecution(kind: ExternalActionKind, patch: Partial<ExternalExecution>): ExternalExecution {
    const all = this.executions();
    const next = { ...all[kind], ...patch, kind, at: new Date().toISOString() };
    all[kind] = next;
    this.sql`INSERT INTO meta (key, value) VALUES (${EXTERNAL_KEY}, ${JSON.stringify(all)})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
    return next;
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

  /** Planner 意图队列：Main/worker/消息路由产生的新意图都先登记在这里，由 Planner 统一规划落地。 */
  private intents(): AgentIntent[] {
    return this.sql<{ seq: number; at: string; from_actor: string; kind: string; text: string; status: string }>`
      SELECT * FROM (SELECT * FROM intents ORDER BY seq DESC LIMIT 50) ORDER BY seq ASC`.map((r) => ({
      seq: r.seq,
      at: r.at,
      fromActor: r.from_actor,
      kind: r.kind,
      text: r.text,
      status: r.status as AgentIntent["status"],
    }));
  }

  /** 登记一条意图进 Planner 队列；审计可见，等 Planner 规划分配。 */
  async submitIntent(input: { fromActor: string; kind: string; text: string }): Promise<number> {
    const now = new Date().toISOString();
    this.sql`INSERT INTO intents (at, from_actor, kind, text, status) VALUES (${now}, ${input.fromActor}, ${input.kind}, ${input.text.slice(0, 2000)}, ${"queued"})`;
    const row = this.sql<{ seq: number }>`SELECT seq FROM intents ORDER BY seq DESC LIMIT 1`;
    const seq = row[0]?.seq ?? 0;
    this.log("planner", "新意图进队列", `#${seq}［${input.kind}］${input.text.slice(0, 150)}`);
    return seq;
  }

  /** 登记意图并立即交给 Planner 规划（控制台/测试入口；群消息和 worker 产出走各自内部路径）。 */
  async submitIntentAndPlan(input: { fromActor: string; kind: string; text: string }): Promise<Result<{ seq: number }>> {
    try {
      if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
      if (this.state.stage === "stopped") return { ok: false, status: 409, error: "项目已停止" };
      const seq = await this.submitIntent(input);
      if (this.state.job !== "running") await this.kickPlanner();
      return { ok: true, value: { seq } };
    } catch (err) {
      return fail(err);
    }
  }

  /** CEO 对本项目的工作指令：进 Planner 意图队列，由 Planner 派岗执行并产出交付文档。 */
  async submitWorkOrder(input: { text: string; fromActor?: string }): Promise<Result<{ seq: number; reply: string }>> {
    try {
      if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
      if (this.state.stage === "stopped") return { ok: false, status: 409, error: "项目已停止" };
      const text = input.text.trim().slice(0, 2000);
      if (!text) return { ok: false, status: 400, error: "工作指令不能为空" };
      const seq = await this.submitIntent({ fromActor: input.fromActor ?? "ceo-telegram", kind: "work-order", text });
      if (this.state.job !== "running") await this.kickPlanner();
      return {
        ok: true,
        value: {
          seq,
          reply: `已把这条工作指令登记为意图 #${seq} 交给 Planner：会派对应岗位实际执行（阶段内的调研/文档深化不需要门禁），产出文档后推送本群。涉及开发、对外、花钱的事项仍会走门禁等你批准。`,
        },
      };
    } catch (err) {
      return fail(err);
    }
  }

  /**
   * 清理历史遗留的排队意图（旧版本误识别的 continue、记录性质的 follow-up 等）：
   * 只标记完成，不触发任何执行，也不推送。work-order/fix/direction 不在清理范围
   * （它们有真实执行语义，交给 Planner 正常处理）。
   */
  async clearStaleIntents(): Promise<Result<{ cleared: number }>> {
    try {
      if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
      const stale = this.sql<{ seq: number }>`SELECT seq FROM intents WHERE status = ${"queued"} AND kind IN (${"continue"}, ${"follow-up"})`;
      if (!stale.length) return { ok: true, value: { cleared: 0 } };
      this.sql`UPDATE intents SET status = ${"done"} WHERE status = ${"queued"} AND kind IN (${"continue"}, ${"follow-up"})`;
      this.log(
        "planner",
        "清理历史遗留的排队意图",
        stale.map((i) => `#${i.seq}`).join("、") + "（continue/follow-up 仅记录，不触发执行）",
      );
      return { ok: true, value: { cleared: stale.length } };
    } catch (err) {
      return fail(err);
    }
  }

  /** Planner 把队列里的意图全部处理完（重做/推进落地）后标记完成。 */
  private completeQueuedIntents(): void {
    this.sql`UPDATE intents SET status = ${"done"} WHERE status = ${"queued"}`;
  }

  private plannerInput(forceKeys?: string[] | null): PlannerInput {
    return {
      stage: this.state.stage,
      present: this.present(),
      decisions: this.decisions(),
      engineering: this.engineering(),
      testVerdict: this.state.testVerdict,
      forceKeys: forceKeys ?? null,
      intents: this.intents().filter((i) => i.status === "queued"),
      executions: this.executions(),
      socialChannels: this.socialChannelStates(),
      slug: this.state.slug,
    };
  }

  private social(): SocialState {
    const row = this.sql<{ value: string | null }>`SELECT value FROM meta WHERE key = ${SOCIAL_KEY}`;
    return row[0]?.value ? migrateSocialState(JSON.parse(row[0].value)) : { drafts: {}, approved: {} };
  }

  private saveSocial(patch: Partial<SocialState>): SocialState {
    const next = { ...this.social(), ...patch };
    this.sql`INSERT INTO meta (key, value) VALUES (${SOCIAL_KEY}, ${JSON.stringify(next)})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
    return next;
  }

  /** 项目开启的社媒渠道；null（还没建议过）按全部开启处理。 */
  private enabledChannelIds(): string[] {
    return this.state.socialChannels ?? SOCIAL_CHANNELS.map((c) => c.id);
  }

  private socialChannelStates(): Record<string, { enabled: boolean; draftReady: boolean }> {
    const social = this.social();
    const enabled = new Set(this.enabledChannelIds());
    return Object.fromEntries(
      SOCIAL_CHANNELS.map((c) => [c.id, { enabled: enabled.has(c.id), draftReady: c.draftReady(social.drafts[c.id]) }]),
    );
  }

  private pendingCtx() {
    return pendingContext(this.engineering(), this.state.testVerdict, this.socialChannelStates());
  }

  /** 测试通过后，对项目已开启的渠道逐个生成待批准草稿。未开启的渠道不生成，也就不会推待批。 */
  private async ensureSocialDrafts(): Promise<void> {
    if (this.state.testVerdict !== "通过") return;
    if (!this.present().has("social-drafts")) return;
    const social = this.social();
    const enabled = new Set(this.enabledChannelIds());
    const draftsHandoff = this.handoffs().find((h) => h.key === "social-drafts")?.content ?? "";
    for (const channel of SOCIAL_CHANNELS) {
      if (!enabled.has(channel.id)) continue;
      if (channel.draftReady(social.drafts[channel.id])) continue;
      const draft = await channel.generateDraft(this.env, {
        name: this.state.name,
        idea: this.state.idea,
        publicUrl: this.engineering().publicUrl,
        socialDrafts: draftsHandoff,
      });
      social.drafts[channel.id] = draft;
      this.saveSocial({ drafts: { ...social.drafts } });
      this.log(
        "marketing",
        `交出${channel.name}发帖草稿`,
        `${"subreddit" in draft ? `版面 r/${draft.subreddit}；` : ""}生成方式：${draft.source}${draft.model ? `（${draft.model}）` : ""}`,
      );
    }
  }

  private messages(): ChatMessage[] {
    return this.sql<{ seq: number; at: string; sender: string; text: string }>`
      SELECT seq, at, sender, text FROM (
        SELECT seq, at, sender, text FROM messages ORDER BY seq DESC LIMIT ${MAX_MESSAGES}
      ) ORDER BY seq ASC`.map((r) => ({
      seq: r.seq,
      at: r.at,
      from: r.sender === "ceo" ? "ceo" : "main",
      text: r.text,
    }));
  }

  private addMessage(from: "ceo" | "main", text: string): ChatMessage {
    const at = new Date().toISOString();
    this.sql`INSERT INTO messages (at, sender, text) VALUES (${at}, ${from}, ${text})`;
    const row = this.sql<{ seq: number }>`SELECT seq FROM messages ORDER BY seq DESC LIMIT 1`[0];
    const extra = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM messages`[0]?.n ?? 0;
    if (extra > MAX_MESSAGES) {
      this.sql`DELETE FROM messages WHERE seq IN (SELECT seq FROM messages ORDER BY seq ASC LIMIT ${extra - MAX_MESSAGES})`;
    }
    return { seq: row?.seq ?? 0, at, from, text };
  }

  private ensureGreeting() {
    if (!this.state.slug) return;
    const n = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM messages`[0]?.n ?? 0;
    if (n) return;
    this.addMessage("main", replyToCeo({ ...EMPTY, ...this.state }, this.plannerInput()));
  }

  private plannerHistory(): PlannerDecisionRecord[] {
    return this.sql<{ seq: number; at: string; body: string }>`
      SELECT seq, at, body FROM (
        SELECT seq, at, body FROM planner_decisions ORDER BY seq DESC LIMIT ${MAX_TRACE}
      ) ORDER BY seq ASC`.map((r) => ({
      seq: r.seq,
      at: r.at,
      ...(JSON.parse(r.body) as PlannerReasoning),
    }));
  }

  private recordPlannerDecision(reasoning: PlannerReasoning) {
    this.sql`INSERT INTO planner_decisions (at, body) VALUES (${new Date().toISOString()}, ${JSON.stringify(reasoning)})`;
    const extra = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM planner_decisions`[0]?.n ?? 0;
    if (extra > MAX_TRACE) {
      this.sql`DELETE FROM planner_decisions WHERE seq IN (SELECT seq FROM planner_decisions ORDER BY seq ASC LIMIT ${extra - MAX_TRACE})`;
    }
    return reasoning;
  }

  private latestPlannerReasoning(input: PlannerInput): PlannerReasoning {
    const latest = this.plannerHistory().at(-1);
    if (latest) {
      const { seq: _seq, at: _at, ...reasoning } = latest;
      return reasoning;
    }
    return {
      ...explainPlan(input, {
        name: this.state.name,
        idea: this.state.idea,
        job: this.state.job,
        jobLabel: this.state.jobLabel,
      }),
      source: "rule-fallback",
      model: null,
    };
  }

  private async mainReply(ceoText?: string, project = { ...EMPTY, ...this.state }): Promise<string> {
    const input = this.plannerInput();
    const composed = await composeMainReply(
      this.env,
      project,
      input,
      ceoText,
      this.messages(),
      this.latestPlannerReasoning(input),
    );
    this.log("main", "回复通道", `${composed.source}${composed.model ? `（${composed.model}）` : ""}`);
    return composed.text;
  }

  private invocations(): WorkerInvocation[] {
    return this.sql<{
      seq: number;
      started_at: string;
      finished_at: string | null;
      worker_id: string;
      worker_title: string;
      task: string;
      input: string;
      output: string | null;
      status: string;
      error: string | null;
    }>`SELECT * FROM (
        SELECT * FROM invocations ORDER BY seq DESC LIMIT ${MAX_TRACE}
      ) ORDER BY seq ASC`.map((r) => ({
      seq: r.seq,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      workerId: r.worker_id,
      workerTitle: r.worker_title,
      task: r.task,
      input: r.input,
      output: r.output,
      status: r.status as InvocationStatus,
      error: r.error,
    }));
  }

  private startInvocation(workerId: string, task: string, input: string): number {
    this.sql`INSERT INTO invocations (started_at, finished_at, worker_id, worker_title, task, input, output, status, error)
      VALUES (${new Date().toISOString()}, ${null}, ${workerId}, ${workerTitle(workerId)}, ${task}, ${input}, ${null}, ${"running"}, ${null})`;
    return this.sql<{ seq: number }>`SELECT seq FROM invocations ORDER BY seq DESC LIMIT 1`[0]?.seq ?? 0;
  }

  private finishInvocation(seq: number, status: InvocationStatus, output: string | null, error: string | null) {
    this.sql`UPDATE invocations SET finished_at = ${new Date().toISOString()}, status = ${status}, output = ${output}, error = ${error}
      WHERE seq = ${seq}`;
  }

  /** 旧项目没有调用表时，用已有交接物补出可查看的历史，不编造输入细节。 */
  private backfillInvocations() {
    const n = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM invocations`[0]?.n ?? 0;
    if (n) return;
    for (const h of this.handoffs().sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
      this.sql`INSERT INTO invocations (started_at, finished_at, worker_id, worker_title, task, input, output, status, error)
        VALUES (${h.updatedAt}, ${h.updatedAt}, ${h.role}, ${workerTitle(h.role)}, ${h.title},
        ${`历史交接物 ${h.path}。当时未单独保存调用输入。`}, ${h.content}, ${"succeeded"}, ${null})`;
    }
  }

  private backfillPlannerHistory() {
    const n = this.sql<{ n: number }>`SELECT COUNT(*) AS n FROM planner_decisions`[0]?.n ?? 0;
    if (n) return;
    const events = this.sql<{ at: string; detail: string | null }>`
      SELECT at, detail FROM audit WHERE actor = ${"planner"} AND event = ${"决定下一步"} ORDER BY seq ASC LIMIT ${MAX_TRACE}`;
    for (const e of events) {
      const body: PlannerReasoning = {
        requirements: `项目「${this.state.name}」。CEO 想法原文：${this.state.idea}`,
        goals: "按当时进展决定下一步 worker。",
        progress: e.detail ? `当时决定：${e.detail}` : "当时决定已记入审计。",
        nextWorkerId: null,
        nextWorkerTitle: null,
        nextAction: e.detail || "决定下一步",
        why: "这是升级前留下的派工记录，当时没有保存完整推理字段。",
        planKind: "idle",
      };
      this.sql`INSERT INTO planner_decisions (at, body) VALUES (${e.at}, ${JSON.stringify(body)})`;
    }
  }

  snapshot(): Result<ProjectSnapshot> {
    if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
    const project = { ...EMPTY, ...this.state, currentWorker: this.state.currentWorker ?? null };
    const decisions = this.decisions();
    const present = this.present();
    const handoffs = this.handoffs();
    const kinds: ExternalActionKind[] = ["public_deploy", "ad_spend", "external_quote", ...SOCIAL_CHANNELS.map((c) => c.actionKind)];
    const engineering = this.engineering();
    const executions = this.executions();
    const social = this.social();
    const input = this.plannerInput();
    this.ensureGreeting();
    this.backfillInvocations();
    this.backfillPlannerHistory();
    const workspace: Record<string, string> = {
      "README.md": renderReadme(project, engineering),
      "STATUS.md": renderStatus(project, present, decisions, engineering),
      "decisions/ceo-decisions.md": renderDecisions(project, decisions),
      "decisions/external-executions.md": renderExecutions(project, Object.values(executions)),
    };
    for (const h of handoffs) workspace[h.path] = h.content;
    for (const channel of SOCIAL_CHANNELS) {
      const draft = social.drafts[channel.id];
      if (channel.draftReady(draft)) {
        workspace[`handoffs/social-draft-${channel.id}.md`] = channel.renderDraftMarkdown(draft, Boolean(social.approved[channel.id]));
      }
    }
    return {
      ok: true,
      value: {
        project,
        handoffs,
        decisions,
        audit: this.auditLog(),
        pending: pendingCeoDecisions(project.stage, present, decisions, this.pendingCtx()),
        externalActions: Object.fromEntries(
          kinds.map((k) => [k, checkExternalAction(project, decisions, k)]),
        ) as Record<ExternalActionKind, ExternalActionCheck>,
        engineering,
        executions,
        social,
        /** 各社媒渠道的开启与配置状态，控制台渲染渠道卡片用。 */
        socialChannels: SOCIAL_CHANNELS.map((c) => ({
          id: c.id,
          name: c.name,
          decisionId: c.decisionId,
          decisionTitle: c.decisionTitle,
          actionKind: c.actionKind,
          actionTitle: c.actionTitle,
          enabled: this.enabledChannelIds().includes(c.id),
          configured: c.credentialsMissing(this.env).length === 0,
          draftReady: c.draftReady(social.drafts[c.id]),
        })),
        /** 决定目录（含渠道门禁），控制台渲染拍板卡用，不写死渠道名单。 */
        decisionCatalog: Object.fromEntries(
          (Object.keys(DECISION_OUTCOMES) as DecisionId[]).map((id) => [
            id,
            { title: DECISION_TITLES[id], outcomes: DECISION_OUTCOMES[id] },
          ]),
        ),
        /** Planner 意图队列（最近 50 条，含已完成）。 */
        intents: this.intents(),
        workspace,
        harness: describeHarness(project, input),
        ceoReport: reportToCeo(project, input),
        messages: this.messages(),
        plannerReasoning: this.latestPlannerReasoning(input),
        plannerHistory: this.plannerHistory(),
        invocations: this.invocations(),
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
    this.log("main", "接收想法并登记独立项目", `slug=${input.slug}；GitHub、Cloudflare 待建；Notion ${notionEnabled(this.env) ? "将同步" : "未配置"}`);
    this.addMessage("ceo", `提交想法：${input.idea}`);
    this.addMessage("main", await this.mainReply());
    await this.kickPlanner();
    return { ok: true, value: this.state };
  }

  /** CEO 在控制台和 Main 对话。只汇报，不派工，不代替门禁；识别到方向澄清/行动指令时作为意图交 Planner 落地。 */
  async talkToMain(text: string): Promise<Result<{ messages: ChatMessage[]; reply: string }>> {
    if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, status: 400, error: "消息不能为空" };
    if (trimmed.length > MAX_CHAT) return { ok: false, status: 400, error: `消息最多 ${MAX_CHAT} 字` };
    // 控制台对话的上下文就是本项目：识别到方向澄清/行动指令时，作为意图进 Planner 队列真实落地
    const brief = {
      slug: this.state.slug,
      name: this.state.name,
      stage: this.state.stage,
      createdAt: this.state.createdAt,
      updatedAt: this.state.updatedAt,
      idea: this.state.idea,
    };
    const decision = await classifyCeoMessage(this.env, trimmed, [brief]);
    if (decision.intent.kind === "redirect" && decision.intent.matchedSlug === this.state.slug) {
      const r = await this.updateDirection(trimmed, "ceo-console");
      if (r.ok) return { ok: true, value: { messages: this.messages(), reply: r.value.reply } };
      return { ok: false, status: r.status, error: r.error };
    }
    if (decision.intent.kind === "continue" && decision.intent.matchedSlug === this.state.slug && this.state.job !== "running") {
      const r = await this.resumePipeline(trimmed, "ceo-console");
      if (r.ok) return { ok: true, value: { messages: this.messages(), reply: r.value.reply } };
      return { ok: false, status: r.status, error: r.error };
    }
    if (decision.intent.kind === "work-order" && decision.intent.matchedSlug === this.state.slug) {
      const r = await this.submitWorkOrder({ text: trimmed, fromActor: "ceo-console" });
      if (r.ok) return { ok: true, value: { messages: this.messages(), reply: r.value.reply } };
      return { ok: false, status: r.status, error: r.error };
    }
    this.addMessage("ceo", trimmed);
    const reply = await this.mainReply(trimmed);
    this.addMessage("main", reply);
    this.log("ceo", "向 Main 发消息", trimmed.slice(0, 200));
    this.log("main", "回复 CEO", reply.slice(0, 200));
    return { ok: true, value: { messages: this.messages(), reply } };
  }

  /**
   * CEO 在 Telegram 群发新想法且匹配到本项目时：记录消息、回复进展，并继续推进流水线。
   * 停在门禁时只重申待批事项，不会绕过门禁。
   */
  async resumePipeline(text: string, fromActor = "ceo-telegram"): Promise<Result<{ reply: string; kicked: boolean }>> {
    if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
    const trimmed = text.trim().slice(0, MAX_CHAT);
    if (trimmed) {
      this.addMessage("ceo", trimmed);
      this.log("ceo", "向 Main 发消息", trimmed.slice(0, 200));
    }
    // 行动指令作为意图进 Planner 队列，由 Planner 统一规划落地
    const seq = await this.submitIntent({ fromActor, kind: "continue", text: trimmed || "继续推进" });
    const reply = await this.mainReply(trimmed || undefined);
    this.addMessage("main", reply);
    this.log("main", "回复 CEO", reply.slice(0, 200));
    if (this.state.job === "running") return { ok: true, value: { reply, kicked: false } };
    await this.kickPlanner();
    return { ok: true, value: { reply, kicked: true } };
  }

  /**
   * CEO 对本项目澄清/修改方向：意图进 Planner 队列，原文写进项目记录（追加到想法原文），
   * Planner 按新方向重做已存在的交接物（force 重做不受当前阶段限制，build 交接物仍受 D1 门禁）。
   * 门禁状态不变；重做完成后标记意图完成并推送通知到 Telegram 群。
   */
  async updateDirection(text: string, fromActor = "ceo-telegram"): Promise<Result<{ reply: string }>> {
    try {
      if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
      if (this.state.stage === "stopped") return { ok: false, status: 409, error: "项目已停止，不再接受方向调整" };
      const trimmed = text.trim().slice(0, MAX_CHAT);
      if (!trimmed) return { ok: false, status: 400, error: "消息不能为空" };
      this.addMessage("ceo", trimmed);
      this.log("ceo", "调整项目方向", trimmed.slice(0, 200));
      // 意图进 Planner 队列：从产生到规划分配到执行产出，全程在意图队列和决策记录里可见
      const seq = await this.submitIntent({ fromActor, kind: "direction", text: trimmed });
      const idea = `${this.state.idea}\n\nCEO 方向澄清（${shanghaiDate()}）：${trimmed}`.slice(0, 4000);
      this.patch({ idea });
      const present = this.present();
      const redo = HANDOFFS.filter((d) => present.has(d.key));
      let reply: string;
      if (redo.length && this.state.job !== "running") {
        await this.kickPlanner(redo.map((d) => d.key));
        reply = [
          `方向已更新并写入项目记录（意图 #${seq} 已进 Planner 队列）。Planner 正在按新方向重做 ${redo.length} 份文档（${redo.map((d) => d.title).join("、")}），完成后我会在这里汇报。`,
          "门禁不受影响：D1 等决定仍等你批准，重做不会绕过任何门禁。",
        ].join("\n");
      } else if (this.state.job === "running") {
        reply = `方向已更新并写入项目记录（意图 #${seq} 已进 Planner 队列）。岗位正在工作中，本轮完成后按新方向继续。`;
      } else {
        reply = `方向已更新并写入项目记录（意图 #${seq} 已进 Planner 队列）。当前没有已生成的文档需要重做。`;
      }
      this.addMessage("main", reply);
      this.log("main", "回复 CEO", reply.slice(0, 200));
      return { ok: true, value: { reply } };
    } catch (err) {
      return fail(err);
    }
  }

  /** Main 把活交给 planner；planner 再按注册表派给 worker。 */
  private async kickPlanner(forceKeys?: string[]) {
    const engineeringFailed = this.engineering().status === "failed";
    const externalFailed = Object.values(this.executions()).some((item) => item.status === "failed");
    this.patch({
      job: "running",
      jobLabel: "Planner 正在决定下一步",
      lastError: engineeringFailed || externalFailed ? this.state.lastError : null,
      currentWorker: null,
    });
    this.log("main", "交给 Planner", forceKeys?.length ? `重做：${forceKeys.join("、")}` : "按当前进展派工");
    await this.queue("runHarness", { forceKeys: forceKeys ?? null });
  }

  async runHarness(payload: { forceKeys: string[] | null; budget?: number }) {
    const remaining = payload.forceKeys ? [...payload.forceKeys] : null;
    // 子请求预算：每次 invocation 最多产出一份交接物，然后排队下一次 invocation。
    // 单次 Worker 调用的子请求有上限，整条流水线挤在一次调用里会超限（研发启动失败）。
    const budget = payload.budget ?? 24;
    try {
      for (let i = 0; i < 40; i++) {
        if (remaining && remaining.length === 0) {
          this.patch({ job: "idle", jobLabel: null, currentWorker: null });
          const pending = pendingCeoDecisions(
            this.state.stage,
            this.present(),
            this.decisions(),
            this.pendingCtx(),
          );
          if (pending.length) this.log("main", "停下来等 CEO 批准", pending.join("、"));
          else this.log("main", "向 CEO 汇报进展", "指定交接物已重做");
          this.addMessage("main", await this.mainReply(undefined, { ...EMPTY, ...this.state, job: "idle", jobLabel: null }));
          // 意图队列里排队的意图已由 Planner 规划执行完毕，标记完成
          this.completeQueuedIntents();
          await this.notifyTelegramText(
            `【${this.state.name}】（${this.state.slug}）指定文档已按新方向重做完成，重做后的文档已逐份推送到本群（含 Notion 完整链接），请直接在此过目。${
              pending.length ? `仍待你批准：${pending.join("、")}。` : ""
            }`,
          );
          return;
        }
        const decided = await decidePlanner(this.env, this.plannerInput(remaining), {
          name: this.state.name,
          idea: this.state.idea,
          job: "idle",
          jobLabel: null,
        });
        const reasoning = this.recordPlannerDecision(decided.reasoning);
        const plan = decided.plan;
        this.log("planner", "决定下一步", plan.kind === "handoff" ? `${plan.workerId} · ${plan.title}` : plan.kind);
        this.log(
          "planner",
          "决策依据",
          `${reasoning.source ?? "rule-fallback"}${reasoning.model ? `（${reasoning.model}）` : ""}｜${reasoning.why}｜下一步：${reasoning.nextAction}`,
        );

        if (plan.kind === "handoff") {
          const def = HANDOFF_BY_KEY.get(plan.key);
          if (!def) throw new Error(`未知交接物 ${plan.key}`);
          assertCanGenerate(this.state, this.decisions(), def.stage);
          await this.produce(def);
          if (remaining) {
            const idx = remaining.indexOf(plan.key);
            if (idx >= 0) remaining.splice(idx, 1);
          }
          const next = stageAfterHandoffs(this.state.stage, this.present());
          if (next !== this.state.stage) await this.setStage(next, "planner", "本阶段交接物已齐");
          // 一份交接物一次 invocation：排队继续，把子请求预算留给下一次调用。
          if (budget > 1) {
            await this.queue("runHarness", { forceKeys: remaining, budget: budget - 1 });
            return;
          }
          this.patch({ job: "idle", jobLabel: null, currentWorker: null });
          this.log("main", "本轮交接物产出已达上限", "其余交接物等下一次触发继续");
          this.addMessage("main", await this.mainReply(undefined, { ...EMPTY, ...this.state, job: "idle", jobLabel: null }));
          return;
        }

        if (plan.kind === "track") {
          const failed = this.failedApprovedExecution();
          if (failed && (failed.retries ?? 0) < MAX_EXTERNAL_RETRIES && canAutoFixExternal(failed.lastError || failed.message)) {
            this.log("planner", "按失败原因重试对外动作", `${failed.action || failed.kind}：${failed.lastError || failed.message}`);
            await this.executeExternal(failed.kind, {});
            continue;
          }
          if (plan.workerId === "marketing") {
            await this.ensureSocialDrafts();
            continue;
          }
        }

        if (plan.kind === "intent-work") {
          // 工作指令落地：CEO/岗位对已有项目的具体工作要求（深入调研、补充文档、查数据等）。
          // 阶段内调研/文档深化不需要门禁，直接派岗产出定制交付文档并推群；
          // 涉及开发/对外/花钱的要求只写进文档，执行仍走门禁。
          const intent = this.intents().find((i) => i.seq === plan.intentSeq && i.status === "queued");
          this.patch({ job: "idle", jobLabel: null, currentWorker: null });
          if (intent) {
            const genStage: GenerationStage =
              this.state.stage === "intake" || this.state.stage === "feasibility" ? this.state.stage : "build";
            const def: HandoffDef = {
              key: `work-${intent.seq}`,
              title: plan.title,
              role: plan.workerId,
              stage: genStage,
              path: `handoffs/work-${intent.seq}.md`,
              template: "work-order",
              dependsOn: [],
              guidance: `这是 CEO 的工作指令（原文：「${intent.text}」）。按指令要求产出这份文档：只做指令要求的事，不启动开发、不执行对外动作、不花钱（那些仍需 CEO 门禁批准）。有外部资料必须标注来源，无法核实的写「待核实」，不得编造。`,
              research: true,
              ceoReview: true,
            };
            this.log(
              "planner",
              "按工作指令派工",
              `#${intent.seq}［${intent.fromActor}］${intent.text.slice(0, 200)} → ${roleTitle(plan.workerId)}「${plan.title}」`,
            );
            await this.produce(def);
            this.sql`UPDATE intents SET status = ${"done"} WHERE seq = ${intent.seq}`;
            this.log("planner", "工作指令完成", `#${intent.seq}「${plan.title}」已产出并推送`);
          } else {
            this.log("planner", "工作指令已处理过", `#${plan.intentSeq}`);
          }
          this.addMessage("main", await this.mainReply(undefined, { ...EMPTY, ...this.state, job: "idle", jobLabel: null }));
          // 继续规划下一步（还有排队的工作指令就接着做；否则记录最新决策，刷新看板「当前进展」）
          if (budget > 1) {
            await this.queue("runHarness", { forceKeys: null, budget: budget - 1 });
            return;
          }
          return;
        }

        if (plan.kind === "intent-fix") {
          // 跨角色意图落地：岗位发现的问题（来源可以是运维/测试/监控）交回研发修复，
          // 走生产问题回炉链路：Cursor 修复 → PR/CI/合并 → 测试 → 重新公开部署。
          const intent = this.intents().find((i) => i.seq === plan.intentSeq && i.status === "queued");
          this.patch({ job: "idle", jobLabel: null, currentWorker: null });
          if (intent) {
            this.patch({ testVerdict: "不通过", lastError: `生产问题：${intent.text.slice(0, 400)}` });
            this.log("planner", "按修复意图把生产问题交回研发", `#${intent.seq}［${intent.fromActor}］${intent.text.slice(0, 400)}`);
            this.saveEngineering({ productionIssue: intent.text, testNote: intent.text });
            await this.sendBack(this.engineering(), "production", intent.text);
          } else {
            this.log("planner", "修复意图已处理过", `#${plan.intentSeq}`);
          }
          this.addMessage("main", await this.mainReply(undefined, { ...EMPTY, ...this.state, job: "idle", jobLabel: null }));
          // 继续规划下一步，记录最新决策（如「研发修复中」），刷新看板「当前进展」
          if (budget > 1) {
            await this.queue("runHarness", { forceKeys: null, budget: budget - 1 });
            return;
          }
          return;
        }

        if (plan.kind === "engineering-start") {
          this.patch({ job: "idle", jobLabel: null, currentWorker: null });
          await this.startEngineering({}, true);
          const pending = pendingCeoDecisions(
            this.state.stage,
            this.present(),
            this.decisions(),
            this.pendingCtx(),
          );
          if (pending.length) this.log("main", "停下来等 CEO 批准", pending.join("、"));
          this.addMessage("main", await this.mainReply(undefined, { ...EMPTY, ...this.state, job: "idle", jobLabel: null }));
          return;
        }

        this.patch({ job: "idle", jobLabel: null, currentWorker: null });
        if (plan.kind === "wait-ceo") {
          this.log("main", "停下来等 CEO 批准", plan.pending.join("、"));
          await this.queue("notifyTelegramPending", {});
        } else {
          this.log("main", "向 CEO 汇报进展", plan.kind === "track" || plan.kind === "wait-worker" ? plan.activity : plan.report);
        }
        this.addMessage("main", await this.mainReply());
        return;
      }
      throw new Error("Planner 循环次数过多，已停止");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.patch({ job: "error", jobLabel: null, lastError: msg, currentWorker: null });
      this.log("planner", "派工失败", msg);
    }
  }

  /** 兼容旧队列名：若还有未跑完的 runRoles，转到 harness。 */
  async runRoles(payload: { stage: GenerationStage; keys: string[] | null }) {
    await this.runHarness({ forceKeys: payload.keys });
  }

  private async produce(def: HandoffDef) {
    this.patch({ jobLabel: `${roleTitle(def.role)}：${def.title}`, currentWorker: def.role });
    const all = new Map(this.handoffs().map((h) => [h.key, h]));
    const decisions = this.decisions();
    const previous = def.dependsOn
      .map((k) => all.get(k))
      .filter((h): h is Handoff => Boolean(h))
      .map((h) => ({ title: h.title, content: h.content }));
    const inputText = [
      `任务：${def.title}（${def.key}）`,
      `项目：${this.state.name}（${this.state.slug}）`,
      `CEO 想法：${this.state.idea}`,
      previous.length ? `前置交接物：${previous.map((p) => p.title).join("、")}` : "前置交接物：无",
      decisions.length ? `CEO 决定：${decisions.map((d) => `${d.id} ${d.outcome}`).join("；")}` : "CEO 决定：无",
      `写作要求：${def.guidance}`,
    ].join("\n");
    const workerDecision = await decideWorker(this.env, workerById(def.role), def.title, inputText);
    const seq = this.startInvocation(
      def.role,
      def.title,
      `${inputText}\n决策（${workerDecision.source}${workerDecision.model ? ` / ${workerDecision.model}` : ""}）：${workerDecision.decision}`,
    );
    try {
      const gen = await generateHandoff(this.env, def, {
        slug: this.state.slug,
        name: this.state.name,
        idea: this.state.idea,
        date: shanghaiDate(),
        ceoNotes: decisions.map((d) => `${d.id} ${d.outcome}：${d.note}`),
        previous,
      });
      let content = banner(this.state, { role: def.role, source: gen.source, model: gen.model }) + gen.content;
      // 市场与社交媒体计划写好后，由市场运营根据项目特点建议开启哪些社媒发帖渠道，
      // 写进交接物并作为项目默认；CEO 之后可在控制台调整。
      if (def.key === "marketing-plan" && this.state.socialChannels === null) {
        const selection = await selectSocialChannels(this.env, {
          name: this.state.name,
          idea: this.state.idea,
          marketingPlan: gen.content,
        });
        content += `\n\n## 社媒发帖渠道建议\n\n- 建议开启：${selection.channels.join("、")}\n- 理由：${selection.reason}\n- CEO 可在控制台调整每个渠道的开启状态。\n`;
        this.patch({ socialChannels: selection.channels });
        this.log("marketing", "建议开启社媒发帖渠道", `${selection.channels.join("、")}；${selection.reason}`);
      }
      const now = new Date().toISOString();
      const old = all.get(def.key);
      this.sql`INSERT INTO handoffs (key, role, title, path, content, source, model, updated_at, notion_page_id)
        VALUES (${def.key}, ${def.role}, ${def.title}, ${def.path}, ${content}, ${gen.source}, ${gen.model}, ${now}, ${old?.notionPageId ?? null})
        ON CONFLICT(key) DO UPDATE SET content = excluded.content, source = excluded.source, model = excluded.model, updated_at = excluded.updated_at`;
      const how = `生成方式：${gen.source}${gen.model ? `（${gen.model}）` : ""}`;
      this.log(def.role, `交出${def.title}`, gen.warning ? `${how}；${gen.warning}` : how);
      this.finishInvocation(seq, "succeeded", content, gen.warning ?? null);
      await this.syncToNotion(def.key, def.title, content, old?.notionPageId ?? null);
      // 需 CEO 过目的交接物：推送 TG 群（摘要 + Notion 完整文档链接），CEO 不用登录网站。
      if (def.ceoReview) await this.pushHandoffToTelegram(def, content);
      // 发现类交接物：从产出里提取可行动意图（如运维发现线上报错→修复意图），交 Planner 统一规划（可跨角色派工）
      if (def.extractIntents) {
        const found = await extractActionableIntents(this.env, { roleTitle: roleTitle(def.role), title: def.title, content });
        for (const item of found) await this.submitIntent({ fromActor: def.role, kind: item.kind, text: item.text });
        if (found.length) {
          this.log(def.role, "从交接物提取可行动意图", found.map((f) => `［${f.kind}］${f.text.slice(0, 80)}`).join("；"));
          await this.kickPlanner();
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finishInvocation(seq, "failed", null, msg);
      throw err;
    }
  }

  /** CEO 在控制台调整本项目的社媒发帖渠道。 */
  async setSocialChannels(input: { channels: string[] }): Promise<Result<ProjectState>> {
    try {
      const valid = new Set(SOCIAL_CHANNELS.map((c) => c.id));
      const unknown = input.channels.filter((c) => !valid.has(c));
      if (unknown.length) throw new GateError(`未知的社媒渠道：${unknown.join("、")}`, 400);
      const channels = SOCIAL_CHANNELS.map((c) => c.id).filter((id) => input.channels.includes(id));
      const removed = (this.state.socialChannels ?? []).filter((id) => !channels.includes(id));
      const added = channels.filter((id) => !(this.state.socialChannels ?? []).includes(id));
      this.patch({ socialChannels: channels });
      this.log(
        "ceo",
        "调整社媒发帖渠道",
        `开启：${channels.length ? channels.join("、") : "无"}${removed.length ? `；关闭：${removed.join("、")}` : ""}${added.length ? `；新开：${added.join("、")}` : ""}`,
      );
      if (added.length) await this.ensureSocialDrafts();
      await this.queue("notifyTelegramPending", {});
      return { ok: true, value: this.state };
    } catch (err) {
      return fail(err);
    }
  }

  private async ensureNotionProjectPage(client: NotionClient): Promise<string> {
    if (this.state.notionPageId) return this.state.notionPageId;
    const id = await client.createPage(
      this.env.NOTION_PARENT_PAGE_ID!,
      `${this.state.name}（${this.state.slug}）`,
      renderReadme(this.state),
    );
    this.patch({ notionPageId: id });
    this.log("planner", "已建立 Notion 项目页", id);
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
      this.log("planner", "Notion 同步失败（不影响项目推进）", err instanceof Error ? err.message : String(err));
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
      const channel = socialChannelByDecision(input.id);
      if (channel && input.outcome === "批准" && !channel.draftReady(this.social().drafts[channel.id])) {
        throw new GateError(`还没有${channel.name}发帖草稿，不能批准发帖`, 409);
      }
      const decision: Decision = {
        id: input.id,
        outcome: input.outcome,
        note: input.note.trim(),
        limit: input.limit?.trim() || undefined,
        decidedAt: new Date().toISOString(),
        recordedBy: input.recordedBy ?? "ceo-console",
      };
      this.sql`INSERT INTO decisions (body) VALUES (${JSON.stringify(decision)})`;
      this.log("ceo", `决定 ${decision.id}：${decision.outcome}`, decision.note);

      const next = stageAfterDecision(this.state.stage, input);
      await this.setStage(next, "ceo", `${decision.id} ${decision.outcome}`);
      if (next === "build" && input.id === "D1") await this.kickPlanner();
      else if (next === "operate") {
        // 公开上线运营：竞品长期监控（名单/基线/周报）从现在开始建立
        this.log("main", "进入运营，开始建立竞品长期监控", "监控名单、基线与首份周报将交监控岗产出");
        await this.kickPlanner();
      } else if (input.id === "D1" && (input.outcome === "改方向" || input.outcome === "只验证先不开发")) {
        this.log("main", "停下来等后续安排", input.outcome);
      } else {
        const pending = pendingCeoDecisions(
          this.state.stage,
          this.present(),
          this.decisions(),
          this.pendingCtx(),
        );
        if (pending.length) this.log("main", "停下来等 CEO 批准", pending.join("、"));
        else this.log("main", "已记录 CEO 决定", `${decision.id} ${decision.outcome}`);
      }
      if ((input.id === "D2" || input.id === "D3" || input.id === "D4" || channel) && input.outcome === "批准") {
        if (channel) {
          // 冻结批准时的草稿；发帖只使用这份，避免批准后草稿被改掉。
          const draft = this.social().drafts[channel.id];
          if (draft) this.saveSocial({ approved: { ...this.social().approved, [channel.id]: draft } });
        }
        const kind: ExternalActionKind =
          input.id === "D2" ? "public_deploy" : input.id === "D3" ? "ad_spend" : input.id === "D4" ? "external_quote" : channel!.actionKind;
        await this.queue("runExternalAction", { kind, note: decision.note, recipient: "", amount: "" });
      }
      if (notionEnabled(this.env)) await this.queue("syncDecisionsToNotion", {});
      this.addMessage("main", await this.mainReply(`我已记录决定 ${decision.id}：${decision.outcome}`));
      await this.queue("notifyTelegramPending", {});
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
      const keys = (input.keys?.length ? input.keys : [...valid]).filter((k) => valid.has(k));
      if (!keys.length) throw new GateError("没有可重做的交接物", 400);
      assertCanGenerate(this.state, this.decisions(), input.stage);
      await this.kickPlanner(keys);
      return { ok: true, value: this.state };
    } catch (err) {
      return fail(err);
    }
  }

  /**
   * 对外动作入口。未批准一律拒绝；批准后真正执行，并把结果写回项目记录。
   * 缺外部账号或接口时明确失败，不假装已执行。
   */
  async requestExternalAction(input: {
    kind: ExternalActionKind;
    note?: string;
    recipient?: string;
    amount?: string;
  }): Promise<Result<{ check: ExternalActionCheck; executed: boolean; message: string; execution: ExternalExecution }>> {
    const check = checkExternalAction(this.state, this.decisions(), input.kind);
    const title = externalActionTitle(input.kind);
    if (!check.allowed) {
      this.log("main", `拒绝对外动作：${title}`, check.reason);
      return { ok: false, status: 403, error: check.reason };
    }
    const role = workerRoleForAction(input.kind);
    // 执行前决策的上下文带上门禁事实（哪个决定已批准、测试结论），避免模型留痕与事实矛盾
    const gate = decisionForAction(input.kind);
    const workerDecision = await decideWorker(
      this.env,
      workerById(role),
      title,
      `门禁已由代码判定允许${gate ? `（CEO 已批准 ${gate}）` : ""}${
        input.kind === "public_deploy" ? `，测试结论：${this.state.testVerdict}` : ""
      }。CEO 原文：${input.note ?? ""}。模型不能改变这个判定，也不要质疑门禁判定。`,
    );
    this.log(role, "执行前决策", `${workerDecision.source}｜${workerDecision.decision.slice(0, 300)}`);
    const execution = await this.executeExternal(input.kind, input);
    if (execution.status === "failed") {
      await this.kickPlanner();
      return { ok: false, status: 409, error: execution.message };
    }
    return { ok: true, value: { check, executed: execution.executed, message: execution.message, execution } };
  }

  async runExternalAction(payload: { kind: ExternalActionKind; note?: string; recipient?: string; amount?: string }) {
    const check = checkExternalAction(this.state, this.decisions(), payload.kind);
    if (!check.allowed) {
      this.saveExecution(payload.kind, { status: "failed", executed: false, message: check.reason, url: null });
      this.log("main", `拒绝对外动作：${externalActionTitle(payload.kind)}`, check.reason);
      return;
    }
    const role = workerRoleForAction(payload.kind);
    // 执行前决策的上下文带上门禁事实（哪个决定已批准、测试结论），避免模型留痕与事实矛盾
    const gate = decisionForAction(payload.kind);
    const workerDecision = await decideWorker(
      this.env,
      workerById(role),
      externalActionTitle(payload.kind),
      `门禁已由代码判定允许${gate ? `（CEO 已批准 ${gate}）` : ""}${
        payload.kind === "public_deploy" ? `，测试结论：${this.state.testVerdict}` : ""
      }。CEO 原文：${payload.note ?? ""}。模型不能改变这个判定，也不要质疑门禁判定。`,
    );
    this.log(role, "执行前决策", `${workerDecision.source}｜${workerDecision.decision.slice(0, 300)}`);
    const execution = await this.executeExternal(payload.kind, payload);
    if (execution.status === "failed") await this.kickPlanner();
  }

  async pollPublicDeploy() {
    const failedBefore = this.executions().public_deploy.status === "failed";
    await this.pollPublicDeployOnce();
    if (!failedBefore && this.executions().public_deploy.status === "failed") await this.kickPlanner();
  }

  private async pollPublicDeployOnce() {
    const current = this.executions().public_deploy;
    if (current.status !== "running") return;
    const polls = ((current as ExternalExecution & { polls?: number }).polls ?? 0) + 1;
    try {
      const result = await pollPublicDeploy({
        env: this.env,
        slug: this.state.slug,
        repoUrl: this.engineering().repoUrl,
      });
      if (result.status === "running") {
        if (polls >= MAX_DEPLOY_POLLS) {
          const message = "公开部署工作流长时间未结束，已停止跟踪";
          this.recordExternalFailure("public_deploy", message);
          this.log("ops", "公开部署失败", message);
          return;
        }
        this.saveExecution("public_deploy", { status: "running", executed: false, message: result.message, url: null });
        await this.schedule(DEPLOY_POLL_SECONDS, "pollPublicDeploy");
        return;
      }
      if (result.status === "succeeded" && result.url) {
        this.saveEngineering({ publicUrl: result.url, publicDeployedAt: new Date().toISOString(), productionIssue: null });
        this.saveExecution("public_deploy", {
          status: "succeeded",
          executed: true,
          message: result.message,
          url: result.url,
          lastError: null,
        });
        this.patch({ lastError: null });
        this.log("ops", "已公开部署", result.message);
        // 修复意图的完整链路（发现→意图→研发修复→测试→重新部署）走完，标记队列里的意图完成
        if (this.intents().some((i) => i.status === "queued")) {
          this.completeQueuedIntents();
          await this.notifyTelegramText(`【${this.state.name}】（${this.state.slug}）修复已完成并重新公开部署：${result.url}。`);
        }
        return;
      }
      this.recordExternalFailure("public_deploy", result.message);
      this.log("ops", "公开部署失败", result.message);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.recordExternalFailure("public_deploy", message);
      this.log("ops", "公开部署失败", message);
    }
  }

  private failedApprovedExecution(): ExternalExecution | null {
    const checks: { kind: ExternalActionKind; decision: DecisionId }[] = [
      { kind: "public_deploy", decision: "D2" },
      { kind: "ad_spend", decision: "D3" },
      { kind: "external_quote", decision: "D4" },
      ...SOCIAL_CHANNELS.map((c) => ({ kind: c.actionKind as ExternalActionKind, decision: c.decisionId as DecisionId })),
    ];
    const latest = new Map(this.decisions().map((d) => [d.id, d]));
    for (const item of checks) {
      if (latest.get(item.decision)?.outcome !== "批准") continue;
      const execution = this.executions()[item.kind];
      if (execution.status === "failed") return execution;
    }
    return null;
  }

  private recordExternalFailure(kind: ExternalActionKind, message: string): ExternalExecution {
    const current = this.executions()[kind];
    const retries = (current.retries ?? 0) + 1;
    const action = externalActionTitle(kind);
    const lastError = `${action}失败：${message}`;
    this.patch({ lastError });
    return this.saveExecution(kind, {
      status: "failed",
      executed: false,
      message,
      url: null,
      retries,
      lastError,
      action,
    });
  }

  private async executeExternal(
    kind: ExternalActionKind,
    input: { note?: string; recipient?: string; amount?: string },
  ): Promise<ExternalExecution> {
    const title = externalActionTitle(kind);
    this.saveExecution(kind, { status: "running", executed: false, message: `正在执行「${title}」`, url: null });
    try {
      if (kind === "public_deploy") {
        const previous = this.executions().public_deploy;
        const started = await startPublicDeploy({
          env: this.env,
          slug: this.state.slug,
          repoUrl: this.engineering().repoUrl,
          testVerdict: this.state.testVerdict,
          preferDirect:
            (previous.retries ?? 0) > 0 ||
            Boolean(this.engineering().productionIssue) ||
            isWorkflowWriteDenied(previous.lastError || previous.message || ""),
        });
        if (started.status === "succeeded" && started.url) {
          this.saveEngineering({ publicUrl: started.url, publicDeployedAt: new Date().toISOString(), productionIssue: null });
          const execution = this.saveExecution(kind, {
            status: "succeeded",
            executed: true,
            message: started.message,
            url: started.url,
            lastError: null,
            action: title,
          });
          this.patch({ lastError: null });
          this.log("ops", "已公开部署", started.message);
          // 修复意图的完整链路（发现→意图→研发修复→测试→重新部署）走完，标记队列里的意图完成
          if (this.intents().some((i) => i.status === "queued")) {
            this.completeQueuedIntents();
            await this.notifyTelegramText(`【${this.state.name}】（${this.state.slug}）修复已完成并重新公开部署：${started.url}。`);
          }
          return execution;
        }
        this.saveExecution(kind, {
          status: "running",
          executed: false,
          message: started.message,
          url: started.workflowUrl,
          action: title,
        });
        this.log("ops", "已触发公开部署", started.message);
        await this.pollPublicDeployOnce();
        return this.executions().public_deploy;
      }
      if (kind === "ad_spend") {
        const latest = this.decisions().filter((d) => d.id === "D3").at(-1);
        const handoffs = new Map(this.handoffs().map((h) => [h.key, h.content]));
        const result = await executeAdSpend({
          env: this.env,
          slug: this.state.slug,
          name: this.state.name,
          budgetLimit: latest?.limit,
          plan: handoffs.get("ads-plan") ?? "",
          creatives: handoffs.get("creative-drafts") ?? "",
        });
        const execution = this.saveExecution(kind, { status: "succeeded", executed: true, message: result.message, url: null });
        this.log("growth", "已执行投放", result.message);
        return execution;
      }
      const socialChannel = socialChannelByActionKind(kind);
      if (socialChannel) {
        const social = this.social();
        const draft = social.approved[socialChannel.id] ?? social.drafts[socialChannel.id];
        if (!socialChannel.draftReady(draft)) throw new ServiceError(`没有可发布的${socialChannel.name}草稿`, 409);
        const result = await socialChannel.execute(this.env, draft);
        const execution = this.saveExecution(kind, {
          status: "succeeded",
          executed: true,
          message: result.message,
          url: result.url,
          lastError: null,
          action: title,
        });
        this.log("marketing", `已发布${socialChannel.name}帖子`, result.message);
        return execution;
      }
      const latest = this.decisions().filter((d) => d.id === "D4").at(-1);
      const quote = this.handoffs().find((h) => h.key === "quote-draft")?.content ?? "";
      const result = await executeExternalQuote({
        env: this.env,
        slug: this.state.slug,
        name: this.state.name,
        priceLimit: latest?.limit,
        quoteDraft: quote,
        recipient: input.recipient || input.note,
        amount: input.amount,
      });
      const execution = this.saveExecution(kind, {
        status: "succeeded",
        executed: true,
        message: result.message,
        url: result.paymentUrl,
      });
      this.log("sales", "已对外报价", result.message);
      return execution;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log(workerRoleForAction(kind), `${title}失败`, message);
      return this.recordExternalFailure(kind, message);
    }
  }

  // ---------- 研发流水线 ----------

  private saveEngineering(p: Partial<EngineeringState>): EngineeringState {
    const next = { ...this.engineering(), ...p, updatedAt: new Date().toISOString() };
    this.sql`INSERT INTO meta (key, value) VALUES (${ENGINEERING_KEY}, ${JSON.stringify(next)})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
    return next;
  }

  private waitForConfig(reason: string, auto: boolean): Result<EngineeringState> {
    const eng = this.saveEngineering({ status: "waiting-config", reason });
    this.log("engineering", "研发等待配置", reason);
    return auto ? { ok: true, value: eng } : { ok: false, status: 409, error: reason };
  }

  /**
   * CEO 批准开发后：建本项目独立仓库（或用 CEO 指定的仓库），让 Cursor Cloud Agent 写代码并开 PR。
   * build 阶段交接物完成后自动调用一次（auto），之后 CEO 可在控制台手动重试。
   */
  async startEngineering(input: { repoUrl?: string; repoName?: string }, auto = false): Promise<Result<EngineeringState>> {
    const seq = this.startInvocation(
      "engineering",
      "建仓并让 Cursor 写代码",
      [
        `项目：${this.state.name}（${this.state.slug}）`,
        `CEO 想法：${this.state.idea}`,
        input.repoUrl ? `指定仓库：${input.repoUrl}` : "仓库：由流水线建立或沿用本项目已有仓库",
        `任务：建立本项目独立仓库，启动 Cursor 研发 agent 写最小可用代码并开 PR`,
      ].join("\n"),
    );
    try {
      if (!auto && this.state.job === "running") throw new GateError("岗位还在工作，请等本轮交接物完成", 409);
      assertCanStartEngineering(this.state, this.decisions(), this.present());
      const workerDecision = await decideWorker(
        this.env,
        workerById("engineering"),
        "建仓并让 Cursor 写代码",
        `项目：${this.state.name}（${this.state.slug}）\nCEO 想法：${this.state.idea}\n门禁已由代码确认可以开工。模型不能跳过门禁。`,
      );
      this.log("engineering", "开工前决策", `${workerDecision.source}｜${workerDecision.decision.slice(0, 300)}`);
      const current = this.engineering();
      if (current.status === "creating-repo" || current.status === "coding") throw new GateError("研发已在进行中", 409);
      if (current.status === "committed" || current.status === "testing" || current.status === "test-passed") {
        throw new GateError("研发已提交代码，后续由合并、测试流程继续", 409);
      }

      if (!this.env.CURSOR_API_KEY) {
        const waiting = this.waitForConfig("公司 Worker 未配置 CURSOR_API_KEY（Secret）", auto);
        this.finishInvocation(seq, "failed", waiting.ok ? waiting.value.reason : null, "公司 Worker 未配置 CURSOR_API_KEY（Secret）");
        return waiting;
      }

      let repo: RepoRef | null = null;
      let source: EngineeringState["repoSource"] = current.repoSource;
      if (input.repoUrl?.trim()) {
        repo = parseProductRepo(input.repoUrl, this.env);
        source = "ceo-provided";
      } else if (current.repoUrl) {
        repo = parseProductRepo(current.repoUrl, this.env);
      } else if (this.env.GITHUB_TOKEN) {
        const name = input.repoName?.trim() || this.state.slug;
        if (!validRepoName(name)) throw new ServiceError("仓库名不合法", 400);
        source = "github-token";
        repo = parseProductRepo(`https://github.com/${this.env.GITHUB_OWNER}/${name}`, this.env);
      } else {
        const reason =
          "没有建仓凭据：请给公司 Worker 配置 GITHUB_TOKEN（Secret），或由 CEO 建好本项目仓库后在控制台填入仓库地址";
        const waiting = this.waitForConfig(reason, auto);
        this.finishInvocation(seq, "failed", null, reason);
        return waiting;
      }

      const hq = await this.hq();
      const autoName = source === "github-token" && !input.repoName?.trim() && !input.repoUrl?.trim() && !current.repoUrl;
      if (source === "github-token" && repo.url !== current.repoUrl) {
        this.saveEngineering({ status: "creating-repo", reason: null, repoSource: source });
        const candidates = autoName ? repoNameCandidates(this.state.slug) : [repo.name];
        let created: RepoRef | null = null;
        let lastError: unknown = null;
        for (const candidate of candidates) {
          const next = parseProductRepo(`https://github.com/${this.env.GITHUB_OWNER}/${candidate}`, this.env);
          if (!(await hq.claimRepo(this.state.slug, next.url))) {
            lastError = new ServiceError(`仓库 ${next.url} 已属于其他项目，不能混用`, 409);
            if (!autoName) throw lastError;
            continue;
          }
          try {
            created = await new GitHubClient(this.env.GITHUB_TOKEN!).createRepo(
              next.owner,
              next.name,
              `${this.state.name}（${this.state.slug}）`,
            );
            break;
          } catch (err) {
            await hq.releaseRepo(this.state.slug, next.url);
            lastError = err;
            const message = err instanceof Error ? err.message : String(err);
            if (!autoName || !message.includes("已存在")) throw err;
          }
        }
        if (!created) throw lastError instanceof Error ? lastError : new ServiceError("没有可用的仓库名", 409);
        repo = created;
        this.log("engineering", "已建立本项目独立仓库", repo.url);
      } else if (!(await hq.claimRepo(this.state.slug, repo.url))) {
        throw new ServiceError(`仓库 ${repo.url} 已属于其他项目，不能混用`, 409);
      }
      this.saveEngineering({ status: "coding", reason: null, repoUrl: repo.url, repoSource: source, polls: 0 });
      this.patch({ lastError: null });

      const cursor = new CursorClient(this.env.CURSOR_API_KEY);
      const { agent, run } = await cursor.createAgent({
        name: `${this.state.slug}：第一期最小可用产品`,
        prompt: buildEngineeringPrompt(this.state, this.handoffs()),
        repoUrl: repo.url,
        model: this.env.CURSOR_MODEL || undefined,
      });
      const eng = this.saveEngineering({
        cursorAgentId: agent.id,
        cursorAgentUrl: agent.url ?? `https://cursor.com/agents/${agent.id}`,
        cursorRunId: run.id,
        runStatus: run.status,
      });
      this.log("engineering", "Cursor 研发 agent 已开工", `${repo.url}；${eng.cursorAgentUrl}`);
      this.finishInvocation(
        seq,
        "succeeded",
        [`状态：${eng.status}`, eng.repoUrl ? `仓库：${eng.repoUrl}` : "", eng.cursorAgentUrl ? `Cursor：${eng.cursorAgentUrl}` : ""]
          .filter(Boolean)
          .join("\n"),
        null,
      );
      await this.schedule(POLL_SECONDS, "pollEngineering");
      return { ok: true, value: eng };
    } catch (err) {
      if (!(err instanceof GateError)) {
        const reason = err instanceof Error ? err.message : String(err);
        this.saveEngineering({ status: "failed", reason });
        this.log("engineering", "研发启动失败", reason);
      }
      const failed = fail(err);
      this.finishInvocation(seq, "failed", null, failed.error);
      return failed;
    }
  }

  /** 定时轮询：Cursor 写代码时查运行状态，PR 开出后查 CI 并在通过后合并。每次轮询后再排下一次。 */
  async pollEngineering() {
    await this.checkEngineering(true);
  }

  async refreshEngineering(): Promise<Result<EngineeringState>> {
    const eng = this.engineering();
    if (eng.status === "failed" && eng.prUrl && eng.prUrl !== eng.mergedPrUrl) {
      this.saveEngineering({ status: "committed", reason: null, polls: 0 });
    } else if (eng.status === "failed" && (eng.retries ?? 0) < MAX_ENGINEERING_RETRIES && !eng.prUrl) {
      await this.kickPlanner();
      return { ok: true, value: this.engineering() };
    }
    const current = this.engineering();
    if (current.status === "test-passed") {
      await this.ensureSocialDrafts();
      await this.queue("notifyTelegramPending", {});
      return { ok: true, value: this.engineering() };
    }
    if (current.status !== "coding" && current.status !== "committed") return { ok: true, value: current };
    const pending = (await this.listSchedules()).some((s) => s.callback === "pollEngineering");
    return { ok: true, value: await this.checkEngineering(!pending) };
  }

  private async checkEngineering(scheduleNext: boolean): Promise<EngineeringState> {
    const eng = this.engineering();
    if (eng.status === "committed" && eng.prUrl) return this.checkPullRequest(eng, eng.polls + 1, async (p) => this.saveEngineering({ ...p, polls: eng.polls + 1 }));
    if (!eng.cursorAgentId || (eng.status !== "coding" && eng.status !== "committed")) return eng;
    const polls = eng.polls + 1;
    const again = async (p: Partial<EngineeringState>) => {
      if (polls >= MAX_POLLS) {
        const reason = eng.status === "coding" ? "Cursor 研发长时间未结束，已停止跟踪；请到 Cursor 查看" : "PR 的 CI 长时间没有结果，已停止跟踪";
        this.log("engineering", "研发跟踪超时", reason);
        return this.saveEngineering({ ...p, status: "failed", reason, polls });
      }
      if (scheduleNext) await this.schedule(POLL_SECONDS, "pollEngineering");
      return this.saveEngineering({ ...p, polls });
    };
    if (!this.env.CURSOR_API_KEY) {
      return this.saveEngineering({ status: "failed", reason: "公司 Worker 的 CURSOR_API_KEY 已被移除，无法跟踪研发进度" });
    }
    return eng.status === "coding" ? this.checkCursorRun(eng, polls, again) : this.checkPullRequest(eng, polls, again);
  }

  private async checkCursorRun(
    eng: EngineeringState,
    polls: number,
    again: (p: Partial<EngineeringState>) => Promise<EngineeringState>,
  ): Promise<EngineeringState> {
    let run: CursorRun;
    try {
      const cursor = new CursorClient(this.env.CURSOR_API_KEY!);
      const agent = await cursor.getAgent(eng.cursorAgentId!);
      run = await cursor.getRun(eng.cursorAgentId!, agent.latestRunId ?? eng.cursorRunId!);
    } catch (err) {
      return again({ reason: `查询 Cursor 进度失败，稍后重试：${err instanceof Error ? err.message : String(err)}` });
    }
    const repoPath = eng.repoUrl?.replace(/^https:\/\//, "").toLowerCase();
    const ours = (run.git?.branches ?? []).filter((b) => b.repoUrl.replace(/^https:\/\//, "").toLowerCase() === repoPath);
    const open = ours.filter((b) => b.prUrl && b.prUrl !== eng.mergedPrUrl).at(-1);
    const progress = {
      cursorRunId: run.id,
      runStatus: run.status,
      branch: open?.branch ?? ours.at(-1)?.branch ?? eng.branch,
      prUrl: open?.prUrl ?? (eng.prUrl !== eng.mergedPrUrl ? eng.prUrl : null),
      reason: null,
    };
    if (CURSOR_ACTIVE.has(run.status)) return again(progress);

    const summary = run.result?.slice(0, 2000) ?? null;
    if (run.status === "FINISHED" && progress.prUrl) {
      this.log("engineering", "Cursor 研发已提交代码，等 CI 通过后自动合并", progress.prUrl);
      return again({ ...progress, status: "committed", summary, polls: 0 });
    }
    if (progress.prUrl && run.status !== "FINISHED") {
      const note = `Cursor 运行结束：${run.status}；PR：${progress.prUrl}`;
      this.log("engineering", "Cursor 运行未正常结束，但已有 PR，继续检查 CI", note);
      this.saveEngineering({ ...progress, status: "committed", summary, polls: 0, reason: null });
      return this.checkPullRequest(this.engineering(), 0, again);
    }
    const reason =
      run.status === "FINISHED" ? "Cursor 运行结束，但没有在本项目仓库开出新的 PR" : `Cursor 运行结束：${run.status}`;
    return this.failEngineeringRun(progress, reason, summary, polls);
  }

  private async failEngineeringRun(
    progress: Partial<EngineeringState>,
    reason: string,
    summary: string | null,
    polls: number,
  ): Promise<EngineeringState> {
    const eng = this.engineering();
    const retries = eng.retries ?? 0;
    const pr = progress.prUrl || eng.prUrl;
    const detail = `${reason}${pr ? `；PR：${pr}` : ""}；已重试 ${retries}/${MAX_ENGINEERING_RETRIES}`;
    this.patch({ lastError: `研发失败：${detail}` });
    this.log("engineering", "研发未完成", detail);
    const failed = this.saveEngineering({ ...progress, status: "failed", reason: detail, summary, polls });
    if (retries < MAX_ENGINEERING_RETRIES && CURSOR_FAILED.has(String(progress.runStatus ?? eng.runStatus ?? ""))) {
      this.saveEngineering({ retries: retries + 1 });
      this.log("engineering", "研发回炉重试", `第 ${retries + 1}/${MAX_ENGINEERING_RETRIES} 次`);
      await this.kickPlanner();
    } else if (retries >= MAX_ENGINEERING_RETRIES) {
      this.log("main", "停下来等 CEO 决定是否继续", "研发多次失败，需要 CEO 决定是否继续");
    }
    return this.engineering();
  }

  /** 产品仓库的 PR 不需要 CEO 批准：CI 通过即由研发侧合并，然后交测试；CI 失败退回 Cursor 修复。 */
  private async checkPullRequest(
    eng: EngineeringState,
    polls: number,
    again: (p: Partial<EngineeringState>) => Promise<EngineeringState>,
  ): Promise<EngineeringState> {
    const pr = eng.prUrl ? parsePullUrl(eng.prUrl) : null;
    if (!pr) return this.saveEngineering({ status: "failed", reason: "没有可合并的 PR 地址" });
    if (!this.env.GITHUB_TOKEN) {
      return again({ reason: "公司 Worker 未配置 GITHUB_TOKEN，无法检查 CI 和自动合并；配置后点「立即同步进度」" });
    }
    const gh = new GitHubClient(this.env.GITHUB_TOKEN);
    try {
      const info = await gh.getPull(pr.owner, pr.name, pr.number);
      if (info.merged) return this.toTesting(eng, "PR 已被合并");
      if (info.state !== "open") return this.saveEngineering({ status: "failed", reason: "PR 已被关闭且未合并" });
      const ci = await gh.ci(pr.owner, pr.name, info.headSha);
      if (ci.state === "pending") return again({ reason: null });
      if (ci.state === "failed") return this.sendBack(eng, "ci", ci.failures.join("\n"));
      await gh.merge(pr.owner, pr.name, pr.number, info.headSha, `${this.state.name}：${eng.prUrl}`);
      return this.toTesting(eng, "CI 通过，研发侧已合并 PR");
    } catch (err) {
      return again({ reason: `检查或合并 PR 失败，稍后重试：${err instanceof Error ? err.message : String(err)}` });
    }
  }

  private toTesting(eng: EngineeringState, why: string): EngineeringState {
    this.log("engineering", why, eng.prUrl ?? "");
    this.log("qa", "收到待测版本", "请按「第一期需求与验收」实测，并在控制台登记结论");
    return this.saveEngineering({
      status: "testing",
      reason: null,
      mergedPrUrl: eng.prUrl,
      mergedAt: new Date().toISOString(),
      testNote: null,
    });
  }

  /** 退回研发：在同一个 Cursor agent 上追加一轮修复。退回次数有上限，超过就停下等人工。 */
  private async sendBack(eng: EngineeringState, kind: "ci" | "qa" | "production", detail: string): Promise<EngineeringState> {
    const label = kind === "ci" ? "CI 未通过" : kind === "production" ? "生产问题" : "测试不通过";
    const rounds = kind === "production" ? (eng.productionFixRounds ?? 0) : eng.fixRounds;
    const limit = kind === "production" ? MAX_PRODUCTION_FIX_ROUNDS : MAX_FIX_ROUNDS;
    if (rounds >= limit) {
      const reason = `${label}，且已退回研发 ${rounds} 次，需要人工处理`;
      this.log("engineering", "停止自动退回", reason);
      this.log("main", "停下来等 CEO 决定", reason);
      return this.saveEngineering({ status: "failed", reason, productionIssue: kind === "production" ? detail : eng.productionIssue });
    }
    try {
      const { run } = await new CursorClient(this.env.CURSOR_API_KEY!).followUp(eng.cursorAgentId!, buildFixPrompt(kind, detail));
      this.log("engineering", `${label}，已退回研发修复`, detail.slice(0, 500));
      await this.schedule(POLL_SECONDS, "pollEngineering");
      return this.saveEngineering({
        status: "coding",
        reason: `${label}，第 ${rounds + 1} 次退回修复`,
        cursorRunId: run.id,
        runStatus: run.status,
        // 新一轮运行开始：清掉上一轮的「研发说明」，避免看板显示旧运行的结论
        summary: null,
        fixRounds: kind === "production" ? eng.fixRounds : eng.fixRounds + 1,
        productionFixRounds: kind === "production" ? rounds + 1 : eng.productionFixRounds ?? 0,
        polls: 0,
      });
    } catch (err) {
      const reason = `${label}，退回研发失败：${err instanceof Error ? err.message : String(err)}`;
      this.log("engineering", "退回研发失败", reason);
      return this.saveEngineering({ status: "failed", reason });
    }
  }

  /** 测试岗登记实测结论。通过才能部署内部预览；不通过退回研发。公开上线仍须 CEO 批准 D2。 */
  async recordTest(input: { verdict: string; note: string }): Promise<Result<EngineeringState>> {
    const eng = this.engineering();
    if (this.state.stage === "stopped") return { ok: false, status: 409, error: "项目已停止" };
    if (eng.status !== "testing") return { ok: false, status: 409, error: "现在没有待测的版本" };
    if (input.verdict !== "通过" && input.verdict !== "不通过") return { ok: false, status: 400, error: "结论只能是「通过」或「不通过」" };
    const note = input.note.trim();
    if (!note) return { ok: false, status: 400, error: "必须写测试说明：测了哪些验收编号、结果如何" };
    const workerDecision = await decideWorker(
      this.env,
      workerById("qa"),
      "登记测试结论",
      `控制台已登记结论：${input.verdict}。说明：${note}。模型不能改写这个结论，也不能在没有实测时改成通过。`,
    );
    this.patch({ testVerdict: input.verdict });
    this.log("qa", `测试结论：${input.verdict}`, `${note}｜决策（${workerDecision.source}）：${workerDecision.decision.slice(0, 300)}`);
    if (input.verdict === "通过") {
      const saved = this.saveEngineering({ status: "test-passed", reason: null, testNote: note });
      await this.ensureSocialDrafts();
      if (saved.productionIssue && isApproved(this.decisions(), "D2")) {
        this.log("ops", "生产问题修复后重新公开部署", saved.productionIssue.slice(0, 300));
        await this.queue("runExternalAction", { kind: "public_deploy", note: "生产问题修复后重新公开部署", recipient: "", amount: "" });
      }
      await this.queue("notifyTelegramPending", {});
      return { ok: true, value: saved };
    }
    this.saveEngineering({ testNote: note });
    return { ok: true, value: await this.sendBack(this.engineering(), "qa", note) };
  }

  /**
   * 公开上线后的生产问题。运维或测试登记后，Planner 把问题交回研发，由 Cursor 修复。
   * 两次仍不能解决就停下，等 CEO 决定。
   */
  async recordProductionIssue(input: { note: string }): Promise<Result<EngineeringState>> {
    const eng = this.engineering();
    if (this.state.stage === "stopped") return { ok: false, status: 409, error: "项目已停止" };
    if (!eng.publicUrl) return { ok: false, status: 409, error: "还没有公开上线，不能登记生产问题" };
    if (eng.status !== "test-passed") return { ok: false, status: 409, error: "研发还在处理上一轮，不能再登记生产问题" };
    const note = input.note.trim();
    if (!note) return { ok: false, status: 400, error: "必须写清生产现象、复现步骤和已看到的错误" };
    if (!eng.cursorAgentId) return { ok: false, status: 409, error: "没有可退回的 Cursor 研发运行" };
    this.patch({ testVerdict: "不通过", lastError: `生产问题：${note.slice(0, 400)}` });
    this.log("ops", "登记生产问题", note.slice(0, 500));
    this.log("qa", "生产复测不通过", note.slice(0, 500));
    this.saveEngineering({ productionIssue: note, testNote: note });
    const next = await this.sendBack(this.engineering(), "production", note);
    await this.kickPlanner();
    return { ok: true, value: next };
  }

  /**
   * 测试通过后，运维把代码部署到本项目独立 Worker 的内部预览，在这里登记地址。
   * 这不是公开上线。公开上线须测试通过且 CEO 批准 D2，批准后由系统真正部署。
   */
  async recordDeployment(input: { url: string; note?: string }): Promise<Result<EngineeringState>> {
    const eng = this.engineering();
    if (this.state.stage === "stopped") return { ok: false, status: 409, error: "项目已停止" };
    if (eng.status !== "test-passed") return { ok: false, status: 409, error: "测试还没有通过，不能部署内部预览" };
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      return { ok: false, status: 400, error: "部署地址不合法" };
    }
    if (url.protocol !== "https:") return { ok: false, status: 400, error: "部署地址必须是 https" };
    const next = this.saveEngineering({
      deployUrl: url.origin,
      deployNote: input.note?.trim() || null,
      deployedAt: new Date().toISOString(),
    });
    this.log("ops", "登记内部预览部署（非公开上线）", `${url.origin}${input.note ? `；${input.note}` : ""}`);
    await this.queue("notifyTelegramPending", {});
    return { ok: true, value: next };
  }

  /** 往 CEO 的 Telegram 群发一条通知（HTML：slug 点按复制、名字加粗）；未配置或未绑定群时静默跳过。 */
  private async notifyTelegramText(text: string): Promise<void> {
    try {
      const hq = await this.hq();
      const chatId = this.env.TELEGRAM_CHAT_ID ?? (await hq.getSetting("telegram_chat_id")) ?? null;
      if (!this.env.TELEGRAM_BOT_TOKEN || !chatId) return;
      // 先截断再转义，避免切断 HTML 实体
      const sent = await sendTelegramMessage({
        env: this.env,
        chatId,
        text: telegramNoticeHtml(text.slice(0, 3800)),
        parseMode: "HTML",
      });
      this.log("system", "Telegram 通知已推送", `message_id=${sent.messageId}`);
    } catch (err) {
      this.log("system", "Telegram 通知失败", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * 新的待批事项出现时，往 CEO 的 Telegram 群推一条带「批准」按钮的消息。
   * 同一批待批只推一次（按 阶段+决定编号 去重）；未配置或未绑定群时静默跳过，不阻塞主流程。
   */
  async notifyTelegramPending(): Promise<void> {
    try {
      const pending = pendingCeoDecisions(this.state.stage, this.present(), this.decisions(), this.pendingCtx());
      // 失败升级 CEO 时（对外动作重试到上限、研发停摆等）即使没有待批门禁，也要把错误推进群。
      const err = this.state.lastError?.slice(0, 200) ?? "";
      if (!pending.length && !err) return;
      const key = `${this.state.stage}:${pending.join(",")}:${err.slice(0, 120)}`;
      if (key === this.state.telegramPendingKey) return;
      const hq = await this.hq();
      const chatId = this.env.TELEGRAM_CHAT_ID ?? (await hq.getSetting("telegram_chat_id")) ?? null;
      if (!this.env.TELEGRAM_BOT_TOKEN || !chatId) return;
      const lines = pending.map((id) => `• ${id} ${DECISION_TITLES[id]}`);
      const parts = [
        `<b>【${escapeTelegramHtml(this.state.name)}】</b>（<code>${this.state.slug}</code>）`,
      ];
      if (pending.length) parts.push(`等待 CEO 批准：\n${lines.join("\n")}`);
      if (err) parts.push(`⚠️ 需要处理：${escapeTelegramHtml(err)}`);
      parts.push(pending.length ? "点按钮直接批准或拒绝；要改条件就回复本条。" : "回复本条消息告诉我怎么处理。");
      const sent = await sendTelegramMessage({
        env: this.env,
        chatId,
        text: parts.join("\n"),
        parseMode: "HTML",
        buttons: pending.length
          ? pending.map((id) => [
              { text: `批准 ${id}`, data: `approve:${this.state.slug}:${id}` },
              { text: `拒绝 ${id}`, data: `reject:${this.state.slug}:${id}` },
            ])
          : undefined,
      });
      // 送达证明：把 Telegram 返回的 message_id 记进审计，可回溯核对
      this.log("system", "Telegram 待批已推送", `message_id=${sent.messageId}（${pending.join("、") || "失败升级"}）`);
      this.patch({ telegramPendingKey: key });
    } catch (err) {
      this.log("system", "Telegram 待批推送失败", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * 补推：把已产出的需 CEO 过目交接物与当前待批门禁推到 TG 群。
   * 用于旧版本产出的文档补推（当时还没有推送机制）、推送格式升级后重发带按钮的待批消息。
   * 文档补推是显式操作，每次调用都会重发；待批门禁默认幂等（去重键一致时不重发），
   * force 时清掉去重键强制按最新格式重发。
   */
  async telegramCatchup(input: { force?: boolean }): Promise<Result<{ docs: number; pendingPushed: boolean }>> {
    try {
      if (!this.state.slug) return { ok: false, status: 404, error: "项目不存在" };
      let docs = 0;
      for (const h of this.handoffs()) {
        const def = HANDOFF_BY_KEY.get(h.key);
        if (!def?.ceoReview) continue;
        await this.pushHandoffToTelegram(def, h.content);
        docs++;
      }
      if (input.force) this.patch({ telegramPendingKey: null });
      await this.notifyTelegramPending();
      this.log(
        "system",
        "补推 CEO 过目文档与待批门禁到 Telegram",
        `${docs} 份文档${input.force ? "；待批门禁已强制按最新格式重发" : ""}`,
      );
      return { ok: true, value: { docs, pendingPushed: Boolean(this.state.telegramPendingKey) } };
    } catch (err) {
      return fail(err);
    }
  }

  /**
   * 需 CEO 过目的交接物产出后推送 TG 群：摘要 + Notion 完整文档链接。
   * HTML 渲染：标题加粗、slug/行内代码点按复制、链接可点、无裸露 Markdown 符号；
   * 单条上限 4096 字（按可见字符估算截断），推送失败不影响项目推进。
   */
  private async pushHandoffToTelegram(def: HandoffDef, content: string): Promise<void> {
    try {
      const hq = await this.hq();
      const chatId = this.env.TELEGRAM_CHAT_ID ?? (await hq.getSetting("telegram_chat_id")) ?? null;
      if (!this.env.TELEGRAM_BOT_TOKEN || !chatId) return;
      const row = this.sql<{ notion_page_id: string | null }>`SELECT notion_page_id FROM handoffs WHERE key = ${def.key}`;
      const pageId = row[0]?.notion_page_id ?? null;
      const link = pageId ? `https://www.notion.so/${pageId.replace(/-/g, "")}` : null;
      const header = `<b>【${escapeTelegramHtml(this.state.name)}】</b>（<code>${this.state.slug}</code>）${escapeTelegramHtml(
        `${roleTitle(def.role)}交出「${def.title}」，请 CEO 过目：`,
      )}`;
      const body = markdownToTelegramHtml(content, 3500);
      const footer = link
        ? `完整文档（Notion，需登录你的工作区打开）：<a href="${link}">${escapeTelegramHtml(this.state.name)} · ${escapeTelegramHtml(def.title)}</a>`
        : "完整文档见控制台（Notion 未同步）";
      const sent = await sendTelegramMessage({
        env: this.env,
        chatId,
        text: `${header}\n\n${body}\n\n${footer}`,
        parseMode: "HTML",
      });
      // 送达证明：把 Telegram 返回的 message_id 记进审计，可回溯核对
      this.log("system", "Telegram 文档已推送", `message_id=${sent.messageId}（${def.title}）`);
    } catch (err) {
      this.log("system", "Telegram 文档推送失败（不影响项目推进）", err instanceof Error ? err.message : String(err));
    }
  }
}
