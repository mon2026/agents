import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handoffsForStage } from "../src/domain/catalog";
import { DECISION_OUTCOMES, DECISION_TITLES } from "../src/domain/types";
import { SOCIAL_CHANNELS } from "../src/external/social-channels";
import { handleTelegramWebhook } from "../src/telegram-webhook";
import type { ProjectSnapshot } from "../src/agents/project";

const TOKEN = "test-ceo-token";
const BASE = "http://localhost";

async function call(path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) {
  const headers: Record<string, string> = {};
  if (init.token !== null) headers.Authorization = `Bearer ${init.token ?? TOKEN}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await exports.default.fetch(`${BASE}/api${path}`, {
    method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: string } };
}

async function snapshot(slug: string): Promise<ProjectSnapshot> {
  const r = await call(`/projects/${slug}`);
  expect(r.status).toBe(200);
  return r.body as unknown as ProjectSnapshot;
}

/** 岗位工作在 Agent 的持久队列里异步执行；等它跑完并到达预期阶段。 */
async function waitFor(slug: string, stage: string): Promise<ProjectSnapshot> {
  for (let i = 0; i < 100; i++) {
    const s = await snapshot(slug);
    if (s.project.job !== "running" && s.project.stage === stage) return s;
    if (s.project.job === "error") throw new Error(s.project.lastError ?? "job error");
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待 ${slug} 进入 ${stage} 超时`);
}

async function submit(slug: string, name = "发票催收提醒") {
  return call("/projects", {
    body: { slug, name, idea: "给小微企业财务用，自动提醒客户逾期发票。三个月内 10 家付费就继续。" },
  });
}

const decide = (slug: string, body: Record<string, string>) =>
  call(`/projects/${slug}/decisions`, { body: { confirm: slug, ...body } });

describe("鉴权", () => {
  it("拍板区是一键批准，不再要原文和 slug 输入", async () => {
    const html = await (await exports.default.fetch(`${BASE}/`)).text();
    const js = await (await exports.default.fetch(`${BASE}/app.js`)).text();
    expect(html).toContain("decision-cards");
    expect(html).not.toContain("data-f=\"decision-form\"");
    expect(html).not.toContain("CEO 原文");
    expect(js).toContain("oneClick: true");
    expect(js).toContain("confirm(`确认批准");
    expect(js).toContain("批准");
    // 控制台文档渲染支持 Markdown 链接（新窗口打开）
    expect(js).toContain("target=\"_blank\"");
    expect(html).toContain("社媒发帖渠道");
    expect(js).toContain("D6 是否在推特发帖");
  });

  it("静态控制台资源带正确 Content-Type，未登录页包含登录表单", async () => {
    const pages = [
      ["/", "text/html; charset=utf-8"],
      ["/index.html", "text/html; charset=utf-8"],
      ["/app.js", "text/javascript; charset=utf-8"],
      ["/style.css", "text/css; charset=utf-8"],
    ] as const;
    for (const [path, type] of pages) {
      const res = await exports.default.fetch(`${BASE}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe(type);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    const html = await (await exports.default.fetch(`${BASE}/`)).text();
    const js = await (await exports.default.fetch(`${BASE}/app.js`)).text();
    expect(html).toContain('id="login"');
    expect(html).toContain("输入 CEO 令牌");
    expect(html).toContain('id="login-form"');
    expect(js).toContain("function showLogin");
    expect(js).toContain("else showLogin()");
    const session = await call("/session", { token: null });
    expect(session.status).toBe(401);
  });

  it("health 不需要令牌，且不泄露令牌", async () => {
    const r = await call("/health", { token: null });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      ok: true,
      llm: "template",
      notion: true,
      ceoTokenConfigured: true,
      cursorConfigured: true,
      githubConfigured: true,
      deepseekConfigured: false,
      cloudflareDeployConfigured: true,
      adsConfigured: true,
      quoteConfigured: true,
    });
    expect(r.body.socialChannels).toEqual([
      { id: "x", name: "推特（X）", configured: true },
      { id: "reddit", name: "Reddit", configured: true },
    ]);
    expect(JSON.stringify(r.body)).not.toMatch(/test-ceo-token|test-cursor-key|test-github-token|test-x-token|test-cf-token|test-ads-token|test-resend|test-stripe/);
  });

  it("没有或错误的 CEO 令牌一律 401", async () => {
    expect((await call("/projects", { token: null })).status).toBe(401);
    expect((await call("/projects", { token: "wrong" })).status).toBe(401);
    expect((await call("/projects", { body: { name: "x", idea: "y" }, token: "wrong" })).status).toBe(401);
  });

  it("不暴露 Agents SDK 的默认 /agents 路由", async () => {
    const res = await exports.default.fetch(`${BASE}/agents/project-agent/anything`);
    expect(res.status).toBe(404);
  });
});

describe("想法登记", () => {
  it("校验输入并保证 slug 唯一", async () => {
    expect((await call("/projects", { body: { name: "", idea: "x" } })).status).toBe(400);
    expect((await call("/projects", { body: { name: "x", idea: "y", slug: "Bad Slug!" } })).status).toBe(400);
    expect((await submit("dup-check")).status).toBe(201);
    const again = await submit("dup-check", "另一个想法");
    expect(again.status).toBe(409);
    await waitFor("dup-check", "feasibility");
  });

  it("中文名称没有 slug 时自动生成", async () => {
    const r = await call("/projects", { body: { name: "中文想法", idea: "测试" } });
    expect(r.status).toBe(201);
    expect(r.body.slug).toMatch(/^idea-[0-9a-f]{6}$/);
  });
});

describe("从想法到 CEO 门禁的完整链路", () => {
  const slug = "invoice-reminder";

  it("提交想法后自动产出想法卡、竞品调研、可行性备忘录（监控移到运营阶段），并停在 D1", async () => {
    const r = await submit(slug);
    expect(r.status).toBe(201);
    expect(r.body.stage).toBe("intake");

    const s = await waitFor(slug, "feasibility");
    expect(s.handoffs.map((h) => h.key).sort()).toEqual(["competitor-research", "feasibility", "idea-card"].sort());
    expect(s.pending).toEqual(["D1"]);
    for (const h of s.handoffs) {
      expect(h.content).toContain(`\`${slug}\``);
      expect(h.content).toContain("草稿，未经 CEO 批准不得对外使用");
    }
    const roles = new Set(s.handoffs.map((h) => h.role));
    expect([...roles].sort()).toEqual(["product", "research"]);
    expect(s.workspace["STATUS.md"]).toContain("等待 CEO 决定 D1");
    expect(s.workspace["README.md"]).toContain("GitHub 待建");
    expect(s.harness.main.status).toBe("waiting");
    expect(s.harness.planner.activity).toContain("门禁");
    expect(s.ceoReport.waitingForCeo).toBe(true);
    expect(s.harness.workers.map((w) => w.id)).toEqual(expect.arrayContaining(["product", "engineering", "qa", "ops", "growth", "sales", "marketing"]));
    expect(s.audit.some((a) => a.actor === "main")).toBe(true);
    expect(s.audit.some((a) => a.actor === "planner")).toBe(true);
    expect(s.messages.length).toBeGreaterThanOrEqual(2);
    expect(s.messages[0]).toMatchObject({ from: "ceo" });
    expect(s.messages.some((m) => m.from === "main" && m.text.includes("待你批准") && m.text.includes("D1"))).toBe(true);
    expect(s.plannerReasoning.planKind).toBe("wait-ceo");
    expect(s.plannerReasoning.why).toContain("D1");
    expect(s.plannerHistory.length).toBeGreaterThan(0);
    expect(s.invocations.map((i) => i.workerId)).toEqual(expect.arrayContaining(["product", "research"]));
    expect(s.invocations.every((i) => i.status === "succeeded" && i.input && i.output)).toBe(true);
    expect(s.invocations[0].startedAt <= s.invocations.at(-1)!.startedAt).toBe(true);
  });

  it("CEO 可以和 Main 对话，记录按项目保存，且对话不能代替门禁", async () => {
    const empty = await call(`/projects/${slug}/messages`, { body: { text: "  " } });
    expect(empty.status).toBe(400);
    const chat = await call(`/projects/${slug}/messages`, { body: { text: "现在进展如何？还要我批什么？" } });
    expect(chat.status).toBe(200);
    expect(chat.body.reply).toContain("现在进展如何");
    expect(chat.body.reply).toContain("待你批准");
    expect(chat.body.reply).toContain("下一步");
    const s = await snapshot(slug);
    expect(s.messages.some((m) => m.from === "ceo" && m.text.includes("现在进展如何"))).toBe(true);
    expect(s.messages.at(-1)).toMatchObject({ from: "main" });
    expect(s.pending).toEqual(["D1"]);
    expect(s.project.stage).toBe("feasibility");
    expect((await call(`/projects/${slug}/regenerate`, { body: { stage: "build" } })).status).toBe(403);

    await submit("chat-other", "另一个想法");
    await waitFor("chat-other", "feasibility");
    const other = await snapshot("chat-other");
    expect(other.messages.some((m) => m.text.includes("现在进展如何"))).toBe(false);
    expect((await call(`/projects/${slug}/messages`, { token: null, body: { text: "hi" } })).status).toBe(401);
  });

  it("未经 CEO 批准，build 岗位不能开工，对外动作全部拒绝", async () => {
    const regen = await call(`/projects/${slug}/regenerate`, { body: { stage: "build" } });
    expect(regen.status).toBe(403);
    for (const kind of ["public_deploy", "ad_spend", "external_quote"]) {
      const a = await call(`/projects/${slug}/actions`, { body: { kind } });
      expect(a.status).toBe(403);
    }
    const s = await snapshot(slug);
    expect(s.handoffs.some((h) => h.key === "engineering-delivery")).toBe(false);
  });

  it("一键批准记录控制台原文，拒绝仍要原文和 slug 确认", async () => {
    await submit("one-click", "一键批准测试");
    await waitFor("one-click", "feasibility");
    const approved = await call("/projects/one-click/decisions", { body: { id: "D1", oneClick: true } });
    expect(approved.status).toBe(200);
    const s = await snapshot("one-click");
    expect(s.decisions.at(-1)).toMatchObject({ id: "D1", outcome: "做", note: "控制台一键批准" });
    expect(s.audit.some((a) => a.event === "决定 D1：做" && a.detail === "控制台一键批准")).toBe(true);

    await submit("one-click-reject", "一键批准拒绝测试");
    await waitFor("one-click-reject", "feasibility");
    expect((await call("/projects/one-click-reject/decisions", { body: { id: "D1", outcome: "不做", note: "先不做" } })).status).toBe(400);
    expect((await decide("one-click-reject", { id: "D1", outcome: "不做", note: "先不做" })).status).toBe(200);
  });

  it("决定必须写原文并手动输入 slug 确认", async () => {
    expect((await call(`/projects/${slug}/decisions`, { body: { id: "D1", outcome: "做", note: "做" } })).status).toBe(400);
    expect(
      (await call(`/projects/${slug}/decisions`, { body: { id: "D1", outcome: "做", note: "做", confirm: "other" } })).status,
    ).toBe(400);
    expect((await decide(slug, { id: "D1", outcome: "做", note: "" })).status).toBe(400);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "上线" })).status).toBe(409);
  });

  it("CEO 批准开发后，各岗位生成 build 阶段交接物草稿并进入 ceo-external", async () => {
    const r = await decide(slug, { id: "D1", outcome: "做", note: "批准开发第一期" });
    expect(r.status).toBe(200);
    expect(r.body.stage).toBe("build");

    const s = await waitFor(slug, "ceo-external");
    const keys = new Set(s.handoffs.map((h) => h.key));
    for (const def of handoffsForStage("build")) expect(keys.has(def.key)).toBe(true);
    expect(s.handoffs.length).toBe(17); // 监控类（名单/基线/周报）移到运营阶段，不在 build 产出
    expect(new Set(s.handoffs.map((h) => h.role)).size).toBe(8);
    expect(s.handoffs.some((h) => h.key === "marketing-plan")).toBe(true);
    expect(s.pending).toEqual([]);
    expect(s.pending).not.toContain("D2");
    expect(s.workspace["decisions/ceo-decisions.md"]).toContain("CEO 原文：批准开发第一期");
    expect(s.project.testVerdict).toBe("未测试");
  });

  it("对外决定：测试未通过不能批准上线；投放必须写预算上限", async () => {
    const d2 = await decide(slug, { id: "D2", outcome: "批准", note: "上线" });
    expect(d2.status).toBe(409);
    expect(d2.body.error).toContain("测试");
    expect((await decide(slug, { id: "D3", outcome: "批准", note: "试投" })).status).toBe(400);
    expect((await decide(slug, { id: "D2", outcome: "不批准", note: "等产品做出来" })).status).toBe(200);
    expect((await snapshot(slug)).project.stage).toBe("ceo-external");
  });

  it("批准后真正执行投放；未批准的仍被拒绝", async () => {
    const d3 = await decide(slug, { id: "D3", outcome: "批准", note: "两周试投", limit: "500 元" });
    expect(d3.status).toBe(200);
    expect(d3.body.stage).toBe("operate");

    let s = await snapshot(slug);
    for (let i = 0; i < 50 && s.executions.ad_spend.status === "idle"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      s = await snapshot(slug);
    }
    for (let i = 0; i < 50 && s.executions.ad_spend.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      s = await snapshot(slug);
    }
    expect(s.executions.ad_spend).toMatchObject({ status: "succeeded", executed: true });
    expect(s.workspace["decisions/external-executions.md"]).toContain("已实际执行");

    const ok = await call(`/projects/${slug}/actions`, { body: { kind: "ad_spend" } });
    expect(ok.status).toBe(200);
    expect(ok.body.executed).toBe(true);

    expect((await call(`/projects/${slug}/actions`, { body: { kind: "external_quote" } })).status).toBe(403);
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "public_deploy" } })).status).toBe(403);

    s = await snapshot(slug);
    expect(s.workspace["decisions/ceo-decisions.md"]).toContain("批准预算上限：500 元");
    expect(s.audit.some((a) => a.event.includes("拒绝对外动作"))).toBe(true);
    const calls = await outboundCalls();
    expect(calls.some((c) => c.url.startsWith("https://ads.mock.test/") && c.auth === "Bearer test-ads-token")).toBe(true);

    expect((await decide(slug, { id: "D4", outcome: "批准", note: "按边界报价", limit: "99 元" })).status).toBe(200);
    s = await snapshot(slug);
    for (let i = 0; i < 50 && s.executions.external_quote.status !== "succeeded" && s.executions.external_quote.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      s = await snapshot(slug);
    }
    expect(s.executions.external_quote).toMatchObject({ status: "succeeded", executed: true });
    expect(s.executions.external_quote.message).toContain("buyer@example.com");
  });

  it("停止后不再派工、不再接受决定", async () => {
    expect((await decide(slug, { id: "D5", outcome: "停止", note: "先停" })).status).toBe(200);
    expect((await snapshot(slug)).project.stage).toBe("stopped");
    expect((await call(`/projects/${slug}/regenerate`, { body: { stage: "build" } })).status).toBe(409);
    expect((await decide(slug, { id: "D5", outcome: "继续", note: "恢复" })).status).toBe(409);
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "ad_spend" } })).status).toBe(403);
  });
});

describe("项目之间互不混用", () => {
  it("A 项目的批准不影响 B 项目", async () => {
    await submit("proj-a", "想法 A");
    await submit("proj-b", "想法 B");
    await waitFor("proj-a", "feasibility");
    await waitFor("proj-b", "feasibility");
    expect((await decide("proj-a", { id: "D1", outcome: "做", note: "A 做" })).status).toBe(200);
    expect((await call("/projects/proj-a/decisions", { body: { id: "D1", outcome: "做", note: "x", confirm: "proj-b" } })).status).toBe(400);

    const b = await snapshot("proj-b");
    expect(b.project.stage).toBe("feasibility");
    expect(b.decisions).toEqual([]);
    expect((await call("/projects/proj-b/regenerate", { body: { stage: "build" } })).status).toBe(403);
    for (const h of b.handoffs) expect(h.content).not.toContain("proj-a");

    await waitFor("proj-a", "ceo-external");
    const list = await call("/projects");
    const stages = Object.fromEntries((list.body as unknown as { slug: string; stage: string }[]).map((p) => [p.slug, p.stage]));
    expect(stages["proj-a"]).toBe("ceo-external");
    expect(stages["proj-b"]).toBe("feasibility");
  });

  it("改方向后重做可行性，并重新等待 D1", async () => {
    await submit("pivot-me", "想转向的想法");
    await waitFor("pivot-me", "feasibility");
    expect((await decide("pivot-me", { id: "D1", outcome: "改方向", note: "改成面向自由职业者" })).status).toBe(200);
    expect((await call("/projects/pivot-me/regenerate", { body: { stage: "feasibility" } })).status).toBe(200);
    const s = await waitFor("pivot-me", "feasibility");
    expect(s.pending).toEqual(["D1"]);
    expect(s.audit.filter((a) => a.event === "交出可行性备忘录").length).toBe(2);
  });
});

type Call = { method: string; url: string; auth: string | null; body: Record<string, unknown> | null };
const outboundCalls = async (): Promise<Call[]> => (await fetch("https://mock.test/calls")).json();
const engineering = (slug: string, body: Record<string, string>) =>
  call(`/projects/${slug}/engineering`, { body: { confirm: slug, ...body } });

async function waitForEngineering(
  slug: string,
  statuses: string[],
  ready: (s: ProjectSnapshot) => boolean = () => true,
): Promise<ProjectSnapshot> {
  for (let i = 0; i < 100; i++) {
    const s = await snapshot(slug);
    if (statuses.includes(s.engineering.status) && ready(s)) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待 ${slug} 研发状态 ${statuses.join("/")} 超时`);
}

async function approvedProject(slug: string) {
  expect((await submit(slug, `研发测试 ${slug}`)).status).toBe(201);
  await waitFor(slug, "feasibility");
  expect((await decide(slug, { id: "D1", outcome: "做", note: "批准开发" })).status).toBe(200);
  await waitFor(slug, "ceo-external");
}

describe("研发流水线：建仓 → Cursor 写代码 → 内部预览", () => {
  it("D1 之前不能启动研发", async () => {
    await submit("eng-early", "还没批准的想法");
    await waitFor("eng-early", "feasibility");
    const r = await engineering("eng-early", { op: "start" });
    expect(r.status).toBe(403);
    expect((await snapshot("eng-early")).engineering.status).toBe("not-started");
  });

  it("CEO 批准开发后自动建独立私有仓库并让 Cursor 写代码，密钥不出现在任何返回里", async () => {
    const slug = "eng-flow";
    await approvedProject(slug);
    // coding 先落盘、Cursor agent 地址要等 API 返回后才写入；等到两者都齐，避免轮询夹在中间。
    const s = await waitForEngineering(
      slug,
      ["coding", "failed"],
      (t) => t.engineering.cursorAgentUrl !== null || t.engineering.status === "failed",
    );
    expect(s.engineering).toMatchObject({
      repoUrl: `https://github.com/mon2026/${slug}`,
      repoSource: "github-token",
      cursorAgentUrl: expect.stringContaining("https://cursor.com/agents/bc-test-"),
    });
    expect(s.workspace["README.md"]).toContain(`GitHub https://github.com/mon2026/${slug}`);
    expect(JSON.stringify(s)).not.toMatch(/test-cursor-key|test-github-token|test-x-token/);

    const calls = await outboundCalls();
    const create = calls.find((c) => c.method === "POST" && c.url.endsWith("/user/repos") && c.body?.name === slug)!;
    expect(create.auth).toBe("Bearer test-github-token");
    expect(create.body).toMatchObject({ private: true, auto_init: true });
    const launch = calls.find((c) => c.url.endsWith("/v1/agents") && JSON.stringify(c.body).includes(`mon2026/${slug}`))!;
    expect(launch.auth).toBe("Bearer test-cursor-key");
    expect(launch.body).toMatchObject({ autoCreatePR: true, repos: [{ url: `https://github.com/mon2026/${slug}`, startingRef: "main" }] });
    const prompt = (launch.body!.prompt as { text: string }).text;
    expect(prompt).toContain(`slug：${slug}`);
    expect(prompt).toContain("ACCESS_TOKEN");
    expect(prompt).toContain("不要执行 wrangler deploy");
    expect(prompt).toContain("第一期需求与验收");
    expect(calls.some((c) => c.url.includes("mon2026/agents") && c.method === "POST")).toBe(false);

    expect((await engineering(slug, { op: "start" })).status).toBe(409);
  });

  it("Cursor 开 PR 后等 CI 通过自动合并并交测试；测试不通过退回研发，新 PR 合并后才能测试通过", async () => {
    const slug = "eng-flow";
    const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
    expect((await engineering(slug, { op: "record-deploy", url: "https://x.workers.dev" })).status).toBe(409);
    expect((await engineering(slug, { op: "record-test", verdict: "通过", note: "x" })).status).toBe(409);
    expect(await refresh()).toMatchObject({ status: "committed", branch: "cursor/mvp", prUrl: `https://github.com/mon2026/${slug}/pull/1` });

    expect(await refresh()).toMatchObject({ status: "testing", mergedPrUrl: `https://github.com/mon2026/${slug}/pull/1` });
    let calls = await outboundCalls();
    const merge = calls.find((c) => c.method === "PUT" && c.url.endsWith(`/repos/mon2026/${slug}/pulls/1/merge`))!;
    expect(merge.auth).toBe("Bearer test-github-token");
    expect(merge.body).toMatchObject({ merge_method: "squash", sha: `sha-${slug}-0` });
    expect(calls.some((c) => c.method === "PUT" && c.url.includes("mon2026/agents"))).toBe(false);
    expect((await engineering(slug, { op: "record-deploy", url: "https://x.workers.dev" })).status).toBe(409);
    let s = await snapshot(slug);
    expect(s.audit.some((a) => a.actor === "qa" && a.event === "收到待测版本")).toBe(true);
    expect(s.workspace["STATUS.md"]).toContain("[x] Cursor 研发的 PR 已在 CI 通过后合并");

    expect((await engineering(slug, { op: "record-test", verdict: "差不多", note: "x" })).status).toBe(400);
    expect((await engineering(slug, { op: "record-test", verdict: "不通过", note: " " })).status).toBe(400);
    const back = await engineering(slug, { op: "record-test", verdict: "不通过", note: "A4：姓名和住址没有被拦截" });
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ status: "coding", fixRounds: 1, testNote: "A4：姓名和住址没有被拦截" });
    calls = await outboundCalls();
    const fix = calls.filter((c) => c.method === "POST" && /\/v1\/agents\/[^/]+\/runs$/.test(c.url)).at(-1)!;
    expect(fix.auth).toBe("Bearer test-cursor-key");
    const fixPrompt = (fix.body!.prompt as { text: string }).text;
    expect(fixPrompt).toContain("A4：姓名和住址没有被拦截");
    expect(fixPrompt).toContain("开新的 PR");

    expect(await refresh()).toMatchObject({ status: "committed", prUrl: `https://github.com/mon2026/${slug}/pull/2` });
    expect(await refresh()).toMatchObject({ status: "testing", mergedPrUrl: `https://github.com/mon2026/${slug}/pull/2` });
    expect((await engineering(slug, { op: "record-test", verdict: "通过", note: "A1–A4 实测通过" })).body).toMatchObject({
      status: "test-passed",
    });
    s = await snapshot(slug);
    expect(s.workspace["STATUS.md"]).toContain("[x] 测试岗实测通过");
    expect(s.audit.some((a) => a.actor === "qa" && a.event === "测试结论：不通过")).toBe(true);

    expect((await call(`/projects/${slug}/engineering`, { body: { op: "record-deploy", url: "https://x.workers.dev", confirm: "other" } })).status).toBe(400);
    expect((await engineering(slug, { op: "record-deploy", url: "http://x.workers.dev" })).status).toBe(400);
    const d = await engineering(slug, { op: "record-deploy", url: `https://${slug}.moncici.workers.dev/`, note: "内部试用" });
    expect(d.status).toBe(200);
    expect(d.body.deployUrl).toBe(`https://${slug}.moncici.workers.dev`);

    s = await snapshot(slug);
    expect(s.workspace["STATUS.md"]).toContain("[x] 已部署到本项目独立 Worker 的内部预览");
    expect(s.audit.some((a) => a.event === "登记内部预览部署（非公开上线）")).toBe(true);
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "public_deploy" } })).status).toBe(403);

    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    let deployed = await snapshot(slug);
    for (let i = 0; i < 50 && deployed.executions.public_deploy.status !== "succeeded" && deployed.executions.public_deploy.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      deployed = await snapshot(slug);
    }
    expect(deployed.executions.public_deploy.status).toBe("succeeded");
    expect(deployed.engineering.publicUrl).toBe(`https://${slug}.moncici.workers.dev`);
    expect(deployed.workspace["STATUS.md"]).toContain("[x] D2 批准后已公开部署到本项目独立 Worker");
    calls = await outboundCalls();
    expect(calls.some((c) => c.method === "POST" && c.url.includes(`/repos/mon2026/${slug}/actions/workflows/public-deploy.yml/dispatches`))).toBe(true);
    expect(JSON.stringify(deployed)).not.toMatch(/test-cf-token|test-github-token/);
  });

  it("CI 失败时不合并，退回研发在原 PR 上修复；修好后再自动合并", async () => {
    const slug = "eng-ci-red";
    await approvedProject(slug);
    await waitForEngineering(slug, ["coding"]);
    const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
    expect(await refresh()).toMatchObject({ status: "committed" });
    expect(await refresh()).toMatchObject({ status: "coding", fixRounds: 1, reason: expect.stringContaining("CI 未通过") });
    let calls = await outboundCalls();
    expect(calls.some((c) => c.method === "PUT" && c.url.includes(`/repos/mon2026/${slug}/`))).toBe(false);
    const fixPrompt = (calls.filter((c) => /\/v1\/agents\/[^/]+\/runs$/.test(c.url)).at(-1)!.body!.prompt as { text: string }).text;
    expect(fixPrompt).toContain("test：failure");
    expect(fixPrompt).toContain("不要另开 PR");

    expect(await refresh()).toMatchObject({ status: "committed", prUrl: `https://github.com/mon2026/${slug}/pull/1` });
    expect(await refresh()).toMatchObject({ status: "testing", mergedPrUrl: `https://github.com/mon2026/${slug}/pull/1` });
    calls = await outboundCalls();
    const merge = calls.find((c) => c.method === "PUT" && c.url.endsWith(`/repos/mon2026/${slug}/pulls/1/merge`))!;
    expect(merge.body).toMatchObject({ sha: `sha-${slug}-1` });
  });

  it("仓库已存在时不抢用；CEO 只能指定公司账号下、不属于其他项目、不是公司系统的仓库", async () => {
    const slug = "taken-repo";
    await approvedProject(slug);
    const started = await waitForEngineering(slug, ["coding"]);
    expect(started.engineering.repoUrl).toBe("https://github.com/mon2026/taken-repo-app");
    expect(started.audit.some((a) => a.event === "已建立本项目独立仓库" && a.detail === "https://github.com/mon2026/taken-repo-app")).toBe(true);

  });

  it("Cursor 取消且没有 PR 时记录失败并自动回炉，重试成功后继续", async () => {
    const slug = "cursor-cancel";
    await approvedProject(slug);
    await waitForEngineering(slug, ["coding"]);
    const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
    await refresh();
    const retried = await waitForEngineering(slug, ["coding"]);
    expect(retried.engineering.retries).toBe(1);
    expect(retried.audit.some((a) => a.event === "研发未完成" && (a.detail ?? "").includes("CANCELLED"))).toBe(true);
    expect(retried.audit.some((a) => a.event === "研发回炉重试")).toBe(true);
    expect(await refresh()).toMatchObject({ status: "committed", prUrl: `https://github.com/mon2026/${slug}/pull/1` });
  });

  it("Cursor 连续取消达到重试上限后停下，等 CEO 决定是否继续", async () => {
    const slug = "cursor-cancel-always";
    await approvedProject(slug);
    await waitForEngineering(slug, ["coding"]);
    for (let i = 0; i < 8; i++) {
      await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } });
      const s = await snapshot(slug);
      if (s.engineering.status === "failed" && (s.engineering.retries ?? 0) >= 3) break;
      await waitForEngineering(slug, ["coding", "failed"]);
    }
    const s = await snapshot(slug);
    expect(s.engineering.status).toBe("failed");
    expect(s.engineering.retries).toBe(3);
    expect(s.ceoReport.summary).toContain("研发多次失败，需要 CEO 决定是否继续");
    expect(s.pending).toEqual(["D5"]);
    expect(s.project.lastError).toContain("CANCELLED");
  });

  it("Cursor 无法访问仓库时标记失败并说明原因", async () => {
    const slug = "no-cursor-access";
    await approvedProject(slug);
    const s = await waitForEngineering(slug, ["failed"]);
    expect(s.engineering.repoUrl).toBe(`https://github.com/mon2026/${slug}`);
    expect(s.engineering.reason).toContain("Cursor 无法使用该仓库");
    expect((await engineering(slug, { op: "start", repoUrl: "https://github.com/mon2026/agents" })).status).toBe(400);
    expect((await engineering(slug, { op: "start", repoUrl: "https://github.com/someone/x" })).status).toBe(400);
    const stolen = await engineering(slug, { op: "start", repoUrl: "https://github.com/mon2026/eng-flow" });
    expect(stolen.status).toBe(409);
    expect(stolen.body.error).toContain("其他项目");
  });

  it("停止的项目不能启动研发", async () => {
    expect((await engineering("invoice-reminder", { op: "start" })).status).toBe(409);
  });
});

async function readyForPublicDeploy(slug: string) {
  await approvedProject(slug);
  await waitForEngineering(slug, ["coding"]);
  const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
  expect(await refresh()).toMatchObject({ status: "committed" });
  expect(await refresh()).toMatchObject({ status: "testing" });
  expect((await engineering(slug, { op: "record-test", verdict: "通过", note: "实测通过" })).status).toBe(200);
  expect((await engineering(slug, { op: "record-deploy", url: `https://${slug}.moncici.workers.dev/` })).status).toBe(200);
}

async function waitForDeploy(slug: string, statuses: string[]): Promise<ProjectSnapshot> {
  for (let i = 0; i < 80; i++) {
    const s = await snapshot(slug);
    if (s.project.job !== "running" && statuses.includes(s.executions.public_deploy.status)) return s;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等待 ${slug} 公开部署 ${statuses.join("/")} 超时`);
}

describe("D2 公开部署失败回流", () => {
  it("部署使用项目记录的仓库名，而不是 slug 拼出来的旧仓库", async () => {
    const slug = "legacy-alert";
    await readyForPublicDeploy(slug);
    expect((await snapshot(slug)).engineering.repoUrl).toBe("https://github.com/mon2026/legacy-alert-app");
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    const deployed = await waitForDeploy(slug, ["succeeded", "failed"]);
    expect(deployed.executions.public_deploy.status).toBe("succeeded");
    const calls = await outboundCalls();
    expect(calls.some((c) => c.url.includes("/repos/mon2026/legacy-alert-app/"))).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/repos/mon2026/legacy-alert/actions/workflows/public-deploy.yml/dispatches"))).toBe(false);
    expect(calls.some((c) => c.url.includes("/repos/mon2026/legacy-alert/contents/.github/workflows/public-deploy.yml"))).toBe(false);
  });

  it("GitHub 拒绝写 workflow 时改从记录仓库直接部署", async () => {
    const slug = "workflow-denied";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    const deployed = await waitForDeploy(slug, ["succeeded", "failed"]);
    expect(deployed.executions.public_deploy.status).toBe("succeeded");
    expect(deployed.engineering.publicUrl).toBe(`https://${slug}.moncici.workers.dev`);
    expect(deployed.executions.public_deploy.message).toContain("直接部署");
    const calls = await outboundCalls();
    expect(calls.some((c) => c.method === "PUT" && c.url.includes(`/repos/mon2026/${slug}/contents/.github/workflows/public-deploy.yml`))).toBe(true);
    expect(calls.some((c) => c.method === "PUT" && c.url.includes(`/workers/scripts/${slug}`))).toBe(true);
    const upload = calls.find((c) => c.method === "POST" && c.url.includes("/workers/assets/upload"));
    expect(upload).toBeTruthy();
    expect(String(upload?.body ?? "")).toContain("text/html; charset=utf-8");
  });

  it("D2 失败后 Planner 收到原因并自动重试，成功后不再升级", async () => {
    const slug = "deploy-retry";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    const deployed = await waitForDeploy(slug, ["succeeded"]);
    expect(deployed.executions.public_deploy.status).toBe("succeeded");
    expect(deployed.executions.public_deploy.retries ?? 0).toBeGreaterThanOrEqual(1);
    expect(deployed.plannerHistory.some((h) => (h.why + h.nextAction + h.progress).includes("失败"))).toBe(true);
    expect(deployed.audit.some((a) => a.event === "按失败原因重试对外动作")).toBe(true);
  });

  it("重试到上限后升级 CEO，Main 回复写出失败原因和需要 CEO 做的事", async () => {
    const slug = "deploy-fail";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    let s = await snapshot(slug);
    for (let i = 0; i < 80; i++) {
      s = await snapshot(slug);
      if (s.project.job !== "running" && (s.executions.public_deploy.retries ?? 0) >= 3 && s.harness.plan.kind === "wait-ceo") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(s.executions.public_deploy.status).toBe("failed");
    expect(s.executions.public_deploy.retries).toBe(3);
    expect(s.project.lastError).toContain("公开部署失败");
    expect(s.harness.plan.kind).toBe("wait-ceo");
    const talk = await call(`/projects/${slug}/messages`, { body: { text: "上线失败了吗" } });
    expect(talk.status).toBe(200);
    const reply = String(talk.body.reply ?? "");
    expect(reply).toContain("公开部署");
    expect(reply).toMatch(/失败/);
    expect(reply).toMatch(/CEO|重试|权限/);
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "ad_spend" } })).status).toBe(403);
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "external_quote" } })).status).toBe(403);
  });
});

describe("生产问题回炉", () => {
  it("公开上线后登记生产问题会退回研发，修好后再公开部署", async () => {
    const slug = "prod-scan";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    const deployed = await waitForDeploy(slug, ["succeeded"]);
    expect(deployed.engineering.publicUrl).toBe(`https://${slug}.moncici.workers.dev`);

    const recorded = await engineering(slug, {
      op: "record-production",
      note: "线上 POST /api/scan 返回 502。Worker 访问 Binance 403，CoinGecko 无 User-Agent 为 403。",
    });
    expect(recorded.status).toBe(200);
    expect(recorded.body.status).toBe("coding");
    expect(recorded.body.productionFixRounds).toBe(1);
    // 新一轮 Cursor 运行开始：上一轮的「研发说明」已清除，看板不再显示旧运行结论
    expect(recorded.body.summary).toBeNull();
    const after = await snapshot(slug);
    expect(after.project.testVerdict).toBe("不通过");
    expect(after.audit.some((a) => a.event === "登记生产问题")).toBe(true);
    expect(after.plannerHistory.some((h) => (h.nextAction + h.why + h.progress).includes("生产") || h.planKind === "track")).toBe(true);

    const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
    expect(await refresh()).toMatchObject({ status: "committed" });
    expect(await refresh()).toMatchObject({ status: "testing" });
    expect((await engineering(slug, { op: "record-test", verdict: "通过", note: "生产问题修复后复测通过" })).status).toBe(200);
    const redeployed = await waitForDeploy(slug, ["succeeded"]);
    expect(redeployed.engineering.productionIssue).toBeNull();
    expect(redeployed.executions.public_deploy.status).toBe("succeeded");
    expect(redeployed.executions.public_deploy.message).toContain("公开部署成功");
    expect(redeployed.executions.public_deploy.message).not.toContain("失败（404）");
  });

  it("跨角色意图流：运维的修复意图进 Planner 队列，Planner 派研发修复并重新部署", async () => {
    const slug = "ops-intent-fix";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    await waitForDeploy(slug, ["succeeded"]);

    // 运维发现线上报错 → 修复意图进 Planner 队列（控制台/测试入口；线上由群消息或交接物提取触发）
    const submitted = await call(`/projects/${slug}/intents`, {
      body: { kind: "fix", text: "线上报错：公开页 POST /api/scan 返回 502，需要研发修复外部行情接口访问。" },
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body.seq).toBeGreaterThan(0);

    // Planner 按意图跨角色派工：问题交回研发（Cursor followUp），走生产问题回炉链路
    let s = await snapshot(slug);
    for (let i = 0; i < 80 && s.engineering.status !== "coding"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await snapshot(slug);
    }
    expect(s.engineering.status).toBe("coding");
    expect(s.engineering.productionIssue).toContain("/api/scan 返回 502");
    expect(s.project.testVerdict).toBe("不通过");
    expect(s.intents.some((i) => i.kind === "fix" && i.status === "queued")).toBe(true);
    expect(s.audit.some((a) => a.event === "按修复意图把生产问题交回研发")).toBe(true);
    expect(s.plannerHistory.some((h) => (h.nextAction + h.why).includes("修复意图"))).toBe(true);
    const calls = await outboundCalls();
    expect(calls.some((c) => c.method === "POST" && /\/v1\/agents\/.+\/runs$/.test(c.url))).toBe(true);

    // 修复 → 测试 → 重新部署；意图标记完成
    const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
    expect(await refresh()).toMatchObject({ status: "committed" });
    expect(await refresh()).toMatchObject({ status: "testing" });
    expect((await engineering(slug, { op: "record-test", verdict: "通过", note: "修复后复测通过" })).status).toBe(200);
    const redeployed = await waitForDeploy(slug, ["succeeded"]);
    expect(redeployed.executions.public_deploy.status).toBe("succeeded");
    expect(redeployed.intents.filter((i) => i.kind === "fix")).toHaveLength(1);
    expect(redeployed.intents.find((i) => i.kind === "fix")!.status).toBe("done");
  });
});

const draftText = (d: unknown) => (d && typeof d === "object" && "text" in d ? String((d as { text: string }).text) : "");
const draftTitle = (d: unknown) => (d && typeof d === "object" && "title" in d ? String((d as { title: string }).title) : "");

describe("社媒发帖门禁（多渠道可插拔）", () => {
  it("渠道注册表：X 和 Reddit 已注册，决策编号和动作类型各自独立", () => {
    expect(SOCIAL_CHANNELS.map((c) => c.id)).toEqual(["x", "reddit"]);
    expect(SOCIAL_CHANNELS.map((c) => c.decisionId)).toEqual(["D6", "D7"]);
    expect(SOCIAL_CHANNELS.map((c) => c.actionKind)).toEqual(["social_post:x", "social_post:reddit"]);
    expect(DECISION_TITLES.D6).toContain("推特");
    expect(DECISION_TITLES.D7).toContain("Reddit");
    expect(DECISION_OUTCOMES.D7).toEqual(["批准", "不批准"]);
  });

  it("测试通过后按已开启渠道生成草稿，未批准不能发帖", async () => {
    const slug = "tweet-draft";
    await readyForPublicDeploy(slug);
    const s = await snapshot(slug);
    // 市场计划生成时渠道建议为默认（模板模式全开），两个渠道都有草稿
    expect(s.project.socialChannels).toEqual(["x", "reddit"]);
    expect(draftText(s.social.drafts.x)).toBeTruthy();
    expect(draftText(s.social.drafts.x)).toContain("tweet-draft");
    expect(draftTitle(s.social.drafts.reddit)).toBeTruthy();
    expect(s.socialChannels.find((c) => c.id === "x")?.draftReady).toBe(true);
    expect(s.pending).toContain("D6");
    expect(s.pending).toContain("D7");
    // 渠道建议写进了市场计划交接物，说明为什么
    const plan = s.handoffs.find((h) => h.key === "marketing-plan");
    expect(plan?.content).toContain("社媒发帖渠道建议");
    expect(plan?.content).toContain("建议开启：x、reddit");
    expect(s.workspace["handoffs/social-draft-x.md"]).toContain("未批准不得发布");
    expect(s.workspace["handoffs/social-draft-reddit.md"]).toContain("未批准不得发布");
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "social_post:x" } })).status).toBe(403);
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "social_post:reddit" } })).status).toBe(403);
    const calls = await outboundCalls();
    expect(calls.some((c) => c.url.startsWith("https://api.x.com/") || c.url.startsWith("https://oauth.reddit.com/") || c.url.startsWith("https://www.reddit.com/"))).toBe(false);
  });

  it("CEO 关闭渠道后：不生成草稿、不推待批、动作被拒；重新开启后恢复", async () => {
    const slug = "channel-off";
    await approvedProject(slug);
    // 测试通过前就关闭 Reddit：之后不会生成 Reddit 草稿，也就不推 D7 待批
    const off = await call(`/projects/${slug}/channels`, { body: { channels: ["x"] } });
    expect(off.status).toBe(200);
    await waitForEngineering(slug, ["coding"]);
    const refresh = async () => (await call(`/projects/${slug}/engineering`, { body: { op: "refresh" } })).body;
    expect(await refresh()).toMatchObject({ status: "committed" });
    expect(await refresh()).toMatchObject({ status: "testing" });
    expect((await engineering(slug, { op: "record-test", verdict: "通过", note: "实测通过" })).status).toBe(200);
    let s = await snapshot(slug);
    expect(s.project.socialChannels).toEqual(["x"]);
    expect(draftText(s.social.drafts.x)).toBeTruthy();
    expect(s.social.drafts.reddit).toBeUndefined();
    expect(s.pending).toContain("D6");
    expect(s.pending).not.toContain("D7");
    expect(s.workspace["handoffs/social-draft-reddit.md"]).toBeUndefined();
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "social_post:reddit" } })).status).toBe(403);
    // 重新开启 Reddit：补生成草稿并重新推待批
    const on = await call(`/projects/${slug}/channels`, { body: { channels: ["x", "reddit"] } });
    expect(on.status).toBe(200);
    s = await snapshot(slug);
    expect(s.pending).toContain("D7");
    expect(draftTitle(s.social.drafts.reddit)).toBeTruthy();
    // 未知渠道 id 拒绝
    expect((await call(`/projects/${slug}/channels`, { body: { channels: ["x", "nope"] } })).status).toBe(400);
  });

  it("批准 D6 后调用 X API 发帖并写回项目；D7 互不影响（逐渠道门禁）", async () => {
    const slug = "tweet-ok";
    await readyForPublicDeploy(slug);
    expect(draftText((await snapshot(slug)).social.drafts.x)).toBeTruthy();
    expect((await decide(slug, { id: "D6", outcome: "批准", note: "同意发这条推特" })).status).toBe(200);
    let s = await snapshot(slug);
    for (let i = 0; i < 50 && s.executions["social_post:x"].status !== "succeeded" && s.executions["social_post:x"].status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await snapshot(slug);
    }
    expect(s.executions["social_post:x"]).toMatchObject({ status: "succeeded", executed: true });
    expect(s.executions["social_post:x"].url).toContain("https://x.com/i/web/status/");
    // D6 只批准了推特；Reddit 仍是待批，动作被拒
    expect(s.pending).toContain("D7");
    expect((await call(`/projects/${slug}/actions`, { body: { kind: "social_post:reddit" } })).status).toBe(403);
    const calls = await outboundCalls();
    expect(calls.some((c) => c.method === "POST" && c.url === "https://api.x.com/2/tweets" && c.auth === "Bearer test-x-token")).toBe(true);
    expect(calls.some((c) => c.url.startsWith("https://oauth.reddit.com/"))).toBe(false);
  });

  it("批准 D7 后调用 Reddit API 发帖并写回项目", async () => {
    const slug = "reddit-ok";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D7", outcome: "批准", note: "同意发这条 Reddit" })).status).toBe(200);
    let s = await snapshot(slug);
    for (let i = 0; i < 50 && s.executions["social_post:reddit"].status !== "succeeded" && s.executions["social_post:reddit"].status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await snapshot(slug);
    }
    expect(s.executions["social_post:reddit"]).toMatchObject({ status: "succeeded", executed: true });
    expect(s.executions["social_post:reddit"].url).toContain("https://www.reddit.com/");
    const calls = await outboundCalls();
    const token = calls.find((c) => c.method === "POST" && c.url === "https://www.reddit.com/api/v1/access_token");
    expect(token).toBeTruthy();
    expect(token!.auth).toContain("Basic ");
    const submit = calls.find((c) => c.method === "POST" && c.url === "https://oauth.reddit.com/api/submit");
    expect(submit).toBeTruthy();
    expect(String(submit!.body)).toContain("sr=CryptoCurrency");
    expect(String(submit!.body)).toContain("kind=self");
    // 项目隔离：另一个项目没批准 D7，动作仍被拒
    await readyForPublicDeploy("reddit-other");
    expect((await call(`/projects/reddit-other/actions`, { body: { kind: "social_post:reddit" } })).status).toBe(403);
  });

  it("发帖失败后回炉 Planner，重试到上限后升级 CEO", async () => {
    const slug = "tweet-fail";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D6", outcome: "批准", note: "同意发帖" })).status).toBe(200);
    let s = await snapshot(slug);
    for (let i = 0; i < 80; i++) {
      s = await snapshot(slug);
      if (s.project.job !== "running" && (s.executions["social_post:x"].retries ?? 0) >= 3 && s.harness.plan.kind === "wait-ceo") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(s.executions["social_post:x"].status).toBe("failed");
    expect(s.executions["social_post:x"].retries).toBe(3);
    expect(s.project.lastError).toContain("推特发帖失败");
    expect(s.plannerHistory.some((h) => (h.why + h.nextAction + h.progress).includes("失败"))).toBe(true);
    expect(s.harness.plan.kind).toBe("wait-ceo");
    const talk = await call(`/projects/${slug}/messages`, { body: { text: "推特发出去了吗" } });
    expect(String(talk.body.reply ?? "")).toMatch(/失败/);
  });
});

describe("Telegram 群聊与门禁批准", () => {
  const tgUpdate = (update: Record<string, unknown>, secret = TOKEN) =>
    exports.default.fetch(`${BASE}/api/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify(update),
    });

  const tgMessage = (updateId: number, chatId: number, fromId: number, text: string) => ({
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId }, from: { id: fromId }, text },
  });

  const tgCallback = (updateId: number, chatId: number, fromId: number, data: string) => ({
    update_id: updateId,
    callback_query: { id: `cq-${updateId}`, from: { id: fromId }, message: { message_id: updateId, chat: { id: chatId } }, data },
  });

  type SentMessage = { chat_id: number; text: string; parse_mode?: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } };
  const sentMessages = async (slug?: string): Promise<SentMessage[]> => {
    const calls = await outboundCalls();
    return calls
      .filter((c) => c.method === "POST" && c.url.includes("api.telegram.org/") && c.url.endsWith("/sendMessage"))
      .map((c) => c.body as unknown as SentMessage)
      .filter((b) => !slug || b.text.includes(slug));
  };

  it("webhook 校验 secret_token；未配置机器人令牌时明确说明要配什么", async () => {
    const update = tgMessage(9001, -100999, 42, "hi");
    expect(
      (
        await exports.default.fetch(`${BASE}/api/telegram/webhook`, {
          method: "POST",
          body: "{}",
        })
      ).status,
    ).toBe(401);
    expect((await tgUpdate(update, "wrong-secret")).status).toBe(401);
    expect((await tgUpdate(update)).status).toBe(200);
    // 未配置 TELEGRAM_BOT_TOKEN：直接调 handler，凭据检查给出可操作的报错
    const noToken = await handleTelegramWebhook(
      new Request("https://virtual-software-company.moncici.workers.dev/api/telegram/webhook", {
        method: "POST",
        headers: { "X-Telegram-Bot-Api-Secret-Token": "s" },
        body: "{}",
      }),
      { TELEGRAM_WEBHOOK_SECRET: "s" } as Env,
    );
    expect(noToken.status).toBe(503);
    const message = await noToken.text();
    expect(message).toContain("TELEGRAM_BOT_TOKEN");
    expect(message).toContain("BotFather");
    const health = await call("/health", { token: null });
    expect(health.body.telegramConfigured).toBe(true);
  });

  it("CEO 在绑定群发消息走 Main 并回复到群里；其他群忽略", async () => {
    expect((await tgUpdate(tgMessage(9002, -100777, 42, "/bind"))).status).toBe(200);
    await submit("tg-chat", "Telegram 聊天");
    await waitFor("tg-chat", "feasibility");
    expect((await tgUpdate(tgMessage(9003, -100777, 42, "现在进展如何"))).status).toBe(200);
    const replies = (await sentMessages()).filter((m) => m.text.includes("Main："));
    expect(replies.at(-1)!.text).toContain("【<code>tg-chat</code>】Main：");
    expect(replies.at(-1)!.parse_mode).toBe("HTML");
    // 等 tg-chat 自己的 D1 待批推送落地，避免它晚到干扰「其他群忽略」的计数
    for (let i = 0; i < 80; i++) {
      if ((await sentMessages("（tg-chat）")).some((m) => m.text.includes("D1"))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // 其他 chat 一律忽略，不回消息
    const before = (await outboundCalls()).length;
    expect((await tgUpdate(tgMessage(9004, -100555, 43, "旁观的群"))).status).toBe(200);
    expect((await outboundCalls()).length).toBe(before);
  });

  it("待批事项推送到绑定群且同一批只推一次；按钮批准/拒绝走和 console 相同的门禁", async () => {
    const slug = "tg-approve";
    // 绑定群（幂等：已绑定同一群时只是重申 CEO 用户）
    expect((await tgUpdate(tgMessage(9099, -100777, 42, "/bind"))).status).toBe(200);
    await readyForPublicDeploy(slug);
    // ceoReview 交接物（想法卡/竞品调研/可行性/需求验收）产出即推群，带 Notion 完整文档链接
    // （竞品监控名单/基线移到运营阶段，D2 批准上线后才产出）
    let docs: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      docs = (await sentMessages(slug)).filter((m) => m.text.includes("请 CEO 过目"));
      if (docs.length >= 4) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(docs.length).toBe(4);
    expect(docs[0].text).toContain("产品经理交出「想法卡」");
    // HTML 渲染：parse_mode、slug 与行内代码点按复制、无裸露 Markdown 符号、Notion 链接可点
    expect(docs[0]).toMatchObject({ parse_mode: "HTML" });
    expect(docs[0].text).toContain(`（<code>${slug}</code>）`);
    expect(docs[0].text).toContain("slug：<code>");
    expect(docs[0].text).not.toMatch(/^#/m);
    expect(docs[0].text).not.toMatch(/^>/m);
    expect(docs[0].text).not.toContain("`");
    expect(docs[0].text).toContain('完整文档（Notion，需登录你的工作区打开）：<a href="https://www.notion.so/');
    expect(docs.some((m) => m.text.includes("市场与竞品调研"))).toBe(true);
    expect(docs.some((m) => m.text.includes("第一期需求与验收"))).toBe(true);
    // 两批待批各推一条：feasibility 的 D1，测试通过后的 D2/D3/D4/D6
    let pushes: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      pushes = (await sentMessages(slug)).filter((m) => m.text.includes("等待 CEO 批准"));
      if (pushes.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(pushes.length).toBe(2);
    expect(pushes[0].text).toContain("D1 是否进入可行性之后的开发");
    expect(pushes[0]).toMatchObject({ parse_mode: "HTML" });
    expect(pushes[0].text).toContain(`（<code>${slug}</code>）`);
    expect(pushes[0].reply_markup!.inline_keyboard[0].map((b) => b.callback_data)).toEqual([
      `approve:${slug}:D1`,
      `reject:${slug}:D1`,
    ]);
    expect(pushes[1].text).toContain("等待 CEO 批准");
    expect(pushes[1].text).toContain("是否公开上线");
    const buttons = pushes[1].reply_markup!.inline_keyboard.flatMap((row) => row.map((b) => b.callback_data));
    expect(buttons).toContain(`approve:${slug}:D2`);
    expect(buttons).toContain(`approve:${slug}:D6`);
    expect(buttons).toContain(`reject:${slug}:D6`);
    // 未批准前不执行公开部署
    expect((await snapshot(slug)).executions.public_deploy.status).toBe("idle");
    // 同一批待批再触发一次（refresh）不重复推
    const keyAfterPush = (await snapshot(slug)).project.telegramPendingKey;
    expect(keyAfterPush).toBeTruthy();
    await engineering(slug, { op: "refresh" });
    await new Promise((r) => setTimeout(r, 400));
    expect((await sentMessages(slug)).filter((m) => m.text.includes("等待 CEO 批准")).length).toBe(2);
    expect((await snapshot(slug)).project.telegramPendingKey).toBe(keyAfterPush);
    // 非绑定的 CEO 用户点按钮：拒绝，不产生决定
    expect((await tgUpdate(tgCallback(9101, -100777, 99, `approve:${slug}:D2`))).status).toBe(200);
    expect((await snapshot(slug)).pending).toContain("D2");
    const answers = (await outboundCalls()).filter((c) => c.url.endsWith("/answerCallbackQuery"));
    expect(answers.at(-1)!.body).toMatchObject({ text: "只有绑定的 CEO 能一键批准" });
    // 绑定的 CEO 点按钮：走 decide 门禁，审计记录 Telegram 一键批准
    expect((await tgUpdate(tgCallback(9102, -100777, 42, `approve:${slug}:D2`))).status).toBe(200);
    const deployed = await waitForDeploy(slug, ["succeeded"]);
    expect(deployed.decisions.at(-1)).toMatchObject({
      id: "D2",
      outcome: "批准",
      note: "Telegram 一键批准",
      recordedBy: "ceo-telegram",
    });
    expect(deployed.audit.some((a) => a.detail?.includes("Telegram 一键批准"))).toBe(true);
    expect(deployed.executions.public_deploy.status).toBe("succeeded");
    // 批准后新待批（D3/D4/D6）再推一条，不再包含 D2（确认消息没有键盘，过滤掉）
    let after: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      after = (await sentMessages(slug)).filter((m) => m.reply_markup && m.text.includes("等待 CEO 批准"));
      if (after.length >= 3) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(after.length).toBe(3);
    const rows2 = after[2].reply_markup!.inline_keyboard.map((row) => row.map((b) => b.callback_data));
    expect(rows2[0]).not.toContain(`approve:${slug}:D2`);
    // D2 批准后进入 operate 阶段，此时门禁只待批社媒渠道（D6/D7，和 console 拍板区一致），每行一对批准/拒绝
    expect(rows2).toEqual([
      [`approve:${slug}:D6`, `reject:${slug}:D6`],
      [`approve:${slug}:D7`, `reject:${slug}:D7`],
    ]);
  });

  it("CEO 点拒绝按钮：走 decide 门禁记录不批准，不执行对外动作", async () => {
    const slug = "tg-reject";
    await readyForPublicDeploy(slug);
    let pushes: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      pushes = (await sentMessages(slug)).filter((m) => m.text.includes("等待 CEO 批准"));
      if (pushes.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(pushes.length).toBeGreaterThan(0);
    expect((await tgUpdate(tgCallback(9150, -100777, 42, `reject:${slug}:D2`))).status).toBe(200);
    const s = await snapshot(slug);
    expect(s.decisions.at(-1)).toMatchObject({
      id: "D2",
      outcome: "不批准",
      note: "Telegram 一键拒绝",
      recordedBy: "ceo-telegram",
    });
    expect(s.executions.public_deploy.status).toBe("idle");
    // 决定记录文档的「记录人」按来源显示
    expect(s.workspace["decisions/ceo-decisions.md"]).toContain("记录人：CEO（Telegram 按钮）");
    const answers = (await outboundCalls()).filter((c) => c.url.endsWith("/answerCallbackQuery"));
    expect(answers.at(-1)!.body).toMatchObject({ text: "已拒绝 D2" });
  });

  it("@机器人名不当项目 slug：去掉提及按普通消息处理", async () => {
    expect((await tgUpdate(tgMessage(9410, -100777, 42, "@company_bot 现在进展如何"))).status).toBe(200);
    let last: SentMessage | undefined;
    for (let i = 0; i < 80; i++) {
      const msgs = await sentMessages();
      last = msgs.at(-1);
      if (last?.text.includes("Main：")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(last).toBeTruthy();
    expect(last!.text).toContain("Main：");
    expect(last!.text).not.toContain("没有项目");
  });

  it("清理历史排队意图：continue/follow-up 标记完成，不触发执行不推送", async () => {
    const slug = "tg-stale-intents";
    await submit(slug);
    await waitFor(slug, "feasibility");
    await call(`/projects/${slug}/intents`, { body: { kind: "follow-up", text: "跟进核实竞品X的定价" } });
    await call(`/projects/${slug}/intents`, { body: { kind: "continue", text: "开始推进" } });
    let s = await snapshot(slug);
    expect(s.intents.filter((i) => i.status === "queued").length).toBeGreaterThanOrEqual(2);
    const pushesBefore = (await sentMessages(slug)).length;
    const r = await call(`/projects/${slug}/intents-cleanup`, { body: {} });
    expect(r.status).toBe(200);
    expect(r.body.cleared).toBeGreaterThanOrEqual(2);
    s = await snapshot(slug);
    expect(s.intents.filter((i) => i.status === "queued")).toHaveLength(0);
    expect(s.audit.some((a) => a.event === "清理历史遗留的排队意图")).toBe(true);
    // 不推送、不触发执行：阶段与门禁不变
    expect((await sentMessages(slug)).length).toBe(pushesBefore);
    expect(s.project.stage).toBe("feasibility");
    expect(s.pending).toContain("D1");
  });

  it("失败升级 CEO 时待批推送带上错误信息，同一个错误不重复推", async () => {
    const slug = "tg-deploy-fail";
    await readyForPublicDeploy(slug);
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    await waitForDeploy(slug, ["failed"]);
    let pushes: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      pushes = (await sentMessages(slug)).filter((m) => m.text.includes("需要处理"));
      if (pushes.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // 工作流部署与直连部署的失败原因不同，各自升级一次；每条都带错误原因
    expect(pushes.length).toBeGreaterThanOrEqual(1);
    for (const p of pushes) {
      expect(p.text).toContain("⚠️ 需要处理");
      expect(p.text).toContain("公开部署失败");
    }
    const keyAfter = (await snapshot(slug)).project.telegramPendingKey;
    await engineering(slug, { op: "refresh" });
    await new Promise((r) => setTimeout(r, 400));
    const after = (await sentMessages(slug)).filter((m) => m.text.includes("需要处理"));
    expect(after.length).toBe(pushes.length);
    expect((await snapshot(slug)).project.telegramPendingKey).toBe(keyAfter);
  });

  it("补推：已产出文档与待批门禁可重推，待批重发后仍走真实门禁", async () => {
    const slug = "tg-catchup";
    await submit(slug);
    await waitFor(slug, "feasibility");
    // 产出时已推 3 份 ceoReview 文档（想法卡+竞品调研+可行性）和 1 条 D1 待批
    let docs: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      docs = (await sentMessages(slug)).filter((m) => m.text.includes("请 CEO 过目"));
      if (docs.length >= 3) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(docs.length).toBe(3);
    // 补推（默认幂等）：文档重发；待批去重键一致（已按新格式推过）不重发
    const r = await call(`/projects/${slug}/telegram-catchup`, { body: {} });
    expect(r.status).toBe(200);
    expect(r.body.docs).toBe(3);
    expect(r.body.pendingPushed).toBe(true);
    let after: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      after = await sentMessages(slug);
      if (after.filter((m) => m.text.includes("请 CEO 过目")).length >= 6) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(after.filter((m) => m.text.includes("请 CEO 过目")).length).toBe(6);
    expect(after.filter((m) => m.text.includes("等待 CEO 批准")).length).toBe(1);
    // 补推（force）：待批门禁强制按最新格式重发，带批准/拒绝按钮
    const forced = await call(`/projects/${slug}/telegram-catchup`, { body: { force: true } });
    expect(forced.status).toBe(200);
    let forcedMsgs: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      forcedMsgs = await sentMessages(slug);
      if (forcedMsgs.filter((m) => m.text.includes("等待 CEO 批准")).length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(forcedMsgs.filter((m) => m.text.includes("请 CEO 过目")).length).toBe(9);
    const pend = forcedMsgs.filter((m) => m.text.includes("等待 CEO 批准"));
    expect(pend.length).toBe(2);
    expect(pend.at(-1)!.reply_markup!.inline_keyboard[0].map((b) => b.callback_data)).toEqual([
      `approve:${slug}:D1`,
      `reject:${slug}:D1`,
    ]);
    // 补推的待批按钮走真实门禁：CEO 点批准后 D1 记录为做（此后 build 流水线继续产出，不再计数）
    expect((await tgUpdate(tgCallback(9160, -100777, 42, `approve:${slug}:D1`))).status).toBe(200);
    const s = await snapshot(slug);
    expect(s.decisions.at(-1)).toMatchObject({ id: "D1", outcome: "做", recordedBy: "ceo-telegram" });
    expect(s.project.stage).toBe("build");
  });

  it("D2 批准上线运营后，竞品长期监控（名单/基线/周报）才开始建立并推群", async () => {
    const slug = "tg-monitor-operate";
    await readyForPublicDeploy(slug);
    expect((await snapshot(slug)).handoffs.map((h) => h.key)).not.toContain("watchlist");
    expect((await decide(slug, { id: "D2", outcome: "批准", note: "公开上线" })).status).toBe(200);
    await waitForDeploy(slug, ["succeeded"]);
    let s = await snapshot(slug);
    for (let i = 0; i < 80; i++) {
      s = await snapshot(slug);
      if (s.handoffs.some((h) => h.key === "weekly-report")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const keys = s.handoffs.map((h) => h.key);
    for (const k of ["watchlist", "baseline", "weekly-report"]) expect(keys).toContain(k);
    expect(s.audit.some((a) => a.event === "进入运营，开始建立竞品长期监控")).toBe(true);
    // 监控名单/基线（ceoReview）推群，带 Notion 链接
    let docs: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      docs = (await sentMessages(slug)).filter(
        (m) => m.text.includes("请 CEO 过目") && (m.text.includes("交出「竞品监控名单与节奏」") || m.text.includes("交出「竞品监控基线」")),
      );
      if (docs.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(docs.length).toBe(2);
    expect(docs.every((m) => m.parse_mode === "HTML")).toBe(true);
  });

  it("CEO 在群里下工作指令：真实派岗产出文档并推群，意图标 done", async () => {
    const slug = "tg-work-order";
    await submit(slug);
    await waitFor(slug, "feasibility");
    // CEO 原话（点名项目 + 具体交付要求）→ 工作指令进 Planner 队列并触发规划
    expect(
      (await tgUpdate(tgMessage(9401, -100777, 42, `再去详细调研 ${slug} 的详细技术方案`))).status,
    ).toBe(200);
    let acked: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      acked = (await sentMessages(slug)).filter((m) => m.text.includes("【工作指令"));
      if (acked.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(acked.at(-1)!.text).toContain("已把这条工作指令登记为意图");
    // Planner 派岗（技术方案 → 研发），产出定制文档（work-1）并推群
    let s = await snapshot(slug);
    for (let i = 0; i < 80; i++) {
      s = await snapshot(slug);
      if (s.handoffs.some((h) => h.key === "work-1")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const work = s.handoffs.find((h) => h.key === "work-1");
    expect(work).toBeTruthy();
    expect(work!.role).toBe("engineering");
    expect(work!.content).toContain("详细技术方案");
    expect(s.intents.filter((i) => i.kind === "work-order")).toHaveLength(1);
    expect(s.intents.find((i) => i.kind === "work-order")!.status).toBe("done");
    expect(s.audit.some((a) => a.event === "按工作指令派工")).toBe(true);
    expect(s.audit.some((a) => a.event === "工作指令完成")).toBe(true);
    // 产出推送（v38 格式：HTML + Notion 链接 + slug 点按复制）
    let docs: SentMessage[] = [];
    for (let i = 0; i < 80; i++) {
      docs = (await sentMessages(slug)).filter((m) => m.text.includes("请 CEO 过目") && m.text.includes("（工作指令）"));
      if (docs.length) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(docs.length).toBe(1);
    expect(docs[0].parse_mode).toBe("HTML");
    expect(docs[0].text).toContain(`（<code>${slug}</code>）`);
    expect(docs[0].text).toContain('完整文档（Notion，需登录你的工作区打开）：<a href="https://www.notion.so/');
    // 送达证明：审计记录 Telegram 返回的 message_id
    expect(s.audit.some((a) => a.event === "Telegram 文档已推送" && (a.detail ?? "").includes("message_id="))).toBe(true);
    // 意图完成后继续规划，看板「当前进展」刷新（最新决策不再是 intent-work 的「待处理」文案）
    let refreshed = s;
    for (let i = 0; i < 80; i++) {
      refreshed = await snapshot(slug);
      if (refreshed.plannerHistory.at(-1)?.planKind !== "intent-work") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(refreshed.plannerHistory.at(-1)!.planKind).not.toBe("intent-work");
    // 门禁不受影响：D1 仍待批，回复不拿「对话不能代替门禁」怼工作指令
    expect(s.pending).toContain("D1");
    expect(acked.at(-1)!.text).not.toContain("对话不能代替门禁");
  });

  it("CEO 配好令牌后可注册 webhook；setup 需要 CEO 令牌", async () => {
    expect((await call("/telegram/setup", { body: {}, token: null })).status).toBe(401);
    const r = await call("/telegram/setup", { body: {} });
    expect(r.status).toBe(200);
    expect(String(r.body.webhookUrl)).toContain("/api/telegram/webhook");
    const calls = await outboundCalls();
    const hook = calls.find((c) => c.method === "POST" && c.url.includes("api.telegram.org/") && c.url.endsWith("/setWebhook"));
    expect(hook).toBeTruthy();
    expect(hook!.body).toMatchObject({ url: expect.stringContaining("/api/telegram/webhook") });
    expect(hook!.body).toHaveProperty("secret_token");
  });

  it("CEO 可换绑新群（旧群失效）；非 CEO 换绑被拒，不能覆盖 CEO 用户", async () => {
    // 前置：前面的测试已绑定 -100777，CEO 用户 42
    const sentTo = async (chat: number) => {
      const calls = await outboundCalls();
      return calls
        .filter((c) => c.method === "POST" && c.url.includes("api.telegram.org/") && c.url.endsWith("/sendMessage"))
        .map((c) => c.body as unknown as { chat_id: string | number; text: string })
        .filter((b) => String(b.chat_id) === String(chat));
    };

    // 非 CEO 在新群 /bind → 拒绝提示，绑定不变
    expect((await tgUpdate(tgMessage(9201, -100333, 99, "/bind"))).status).toBe(200);
    expect((await sentTo(-100333)).at(-1)!.text).toContain("只有绑定的 CEO 能换绑");
    expect((await tgUpdate(tgMessage(9202, -100777, 42, "@tg-chat 在吗"))).status).toBe(200);
    expect((await sentTo(-100777)).filter((m) => m.text.includes("Main：")).at(-1)!.text).toContain("【<code>tg-chat</code>】Main：");

    // 非 CEO 在绑定群 /bind → 拒绝，CEO 用户不被覆盖
    expect((await tgUpdate(tgMessage(9203, -100777, 88, "/bind"))).status).toBe(200);
    expect((await sentTo(-100777)).at(-1)!.text).toContain("只有绑定的 CEO 能更改绑定");

    // CEO 在新群 /bind → 换绑成功（若上一步覆盖了 CEO 用户，这里会被拒）
    expect((await tgUpdate(tgMessage(9204, -100333, 42, "/bind"))).status).toBe(200);
    expect((await sentTo(-100333)).filter((m) => m.text.includes("切换")).at(-1)!.text).toContain("已把 CEO 通知群切换到本群");

    // 旧群消息 → 按其他群忽略（无新回复）
    const beforeOld = (await sentTo(-100777)).length;
    expect((await tgUpdate(tgMessage(9205, -100777, 42, "旧群说话"))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect((await sentTo(-100777)).length).toBe(beforeOld);

    // 新群消息 → Main 回复到新群
    expect((await tgUpdate(tgMessage(9206, -100333, 42, "@tg-chat 现在进展如何"))).status).toBe(200);
    expect((await sentTo(-100333)).filter((m) => m.text.includes("Main：")).at(-1)!.text).toContain("【<code>tg-chat</code>】Main：");

    // 新待批事项推送到新群
    await submit("tg-rebind", "换绑后的推送");
    await waitFor("tg-rebind", "feasibility");
    let push: { text: string } | undefined;
    for (let i = 0; i < 80; i++) {
      push = (await sentTo(-100333)).filter((m) => m.text.includes("tg-rebind")).at(-1);
      if (push) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(push).toBeTruthy();
    expect(push!.text).toContain("D1 是否进入可行性之后的开发");

    // /start 只打招呼，不换绑：CEO 在另一个群 /start 后绑定仍在
    expect((await tgUpdate(tgMessage(9207, -100222, 42, "/start"))).status).toBe(200);
    expect((await sentTo(-100222)).at(-1)!.text).toContain("/bind");
    expect((await tgUpdate(tgMessage(9208, -100333, 42, "@tg-rebind 收到"))).status).toBe(200);
    expect((await sentTo(-100333)).filter((m) => m.text.includes("Main：")).at(-1)!.text).toContain("【<code>tg-rebind</code>】Main：");
  });
});

describe("Telegram 意图路由：登记与续接项目", () => {
  const tgUpdate = (update: Record<string, unknown>, secret = TOKEN) =>
    exports.default.fetch(`${BASE}/api/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify(update),
    });
  const tgMessage = (updateId: number, chatId: number, fromId: number, text: string) => ({
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId }, from: { id: fromId }, text },
  });
  type SentMessage = { chat_id: number; text: string };
  const sentTo = async (chat: number): Promise<SentMessage[]> => {
    const calls = await outboundCalls();
    return calls
      .filter((c) => c.method === "POST" && c.url.includes("api.telegram.org/") && c.url.endsWith("/sendMessage"))
      .map((c) => c.body as unknown as SentMessage)
      .filter((b) => String(b.chat_id) === String(chat));
  };
  const CHAT = -100333; // 前一个 describe 已把绑定群换到这里；单独跑本 describe 时自行绑定

  it("新想法没有相似项目时登记新项目并进入调研流程", async () => {
    // 幂等绑定：整文件跑时已是本群，单独跑时完成首次绑定
    expect((await tgUpdate(tgMessage(9299, CHAT, 42, "/bind"))).status).toBe(200);
    expect((await tgUpdate(tgMessage(9300, CHAT, 42, "调研一下跑付平台"))).status).toBe(200);
    let reply: SentMessage | undefined;
    for (let i = 0; i < 80; i++) {
      reply = (await sentTo(CHAT)).filter((m) => m.text.includes("【新项目")).at(-1);
      if (reply) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(reply).toBeTruthy();
    expect(reply!.text).toContain("跑付平台");
    expect(reply!.text).toContain("调研流程");
    const slug = /【新项目 ([a-z0-9-]+)】/.exec(reply!.text)![1];
    // 新项目进入 intake 并产出第一份交接物（想法卡）
    let s = await snapshot(slug);
    for (let i = 0; i < 100 && !s.handoffs.some((h) => h.key === "idea-card"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await snapshot(slug);
    }
    expect(s.handoffs.some((h) => h.key === "idea-card")).toBe(true);
    expect(s.project.name).toBe("跑付平台");
    expect(s.project.idea).toContain("调研一下跑付平台");
    // 登记处带上了想法原文，供后续相似匹配
    const list = (await call("/projects")).body as unknown as { slug: string; idea?: string }[];
    expect(list.some((p) => p.slug === slug && (p.idea ?? "").includes("跑付平台"))).toBe(true);
  });

  it("消息与已有项目相似时续接该项目并继续推进", async () => {
    expect((await tgUpdate(tgMessage(9298, CHAT, 42, "/bind"))).status).toBe(200);
    await submit("pay-continue", "跑付聚合比价工具");
    await waitFor("pay-continue", "feasibility");
    expect((await tgUpdate(tgMessage(9301, CHAT, 42, "调研一下跑付聚合比价工具"))).status).toBe(200);
    let reply: SentMessage | undefined;
    for (let i = 0; i < 80; i++) {
      reply = (await sentTo(CHAT)).filter((m) => m.text.includes("【续接项目")).at(-1);
      if (reply) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(reply).toBeTruthy();
    expect(reply!.text).toContain("【续接项目 pay-continue】");
    expect(reply!.text).toContain("跑付聚合比价工具");
    expect(reply!.text).toContain("待你批准：D1");
    // 没有登记新项目
    const list = (await call("/projects")).body as unknown as { name: string }[];
    expect(list.some((p) => p.name === "跑付聚合比价工具的调研")).toBe(false);
  });

  it("要项目列表时回复清单", async () => {
    expect((await tgUpdate(tgMessage(9297, CHAT, 42, "/bind"))).status).toBe(200);
    expect((await tgUpdate(tgMessage(9302, CHAT, 42, "项目列表"))).status).toBe(200);
    let reply: SentMessage | undefined;
    for (let i = 0; i < 80; i++) {
      reply = (await sentTo(CHAT)).filter((m) => m.text.includes("个项目")).at(-1);
      if (reply) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(reply).toBeTruthy();
    expect(reply!.text).toContain("pay-continue");
  });

  it("纯进展询问仍回最近更新项目的状态报告", async () => {
    expect((await tgUpdate(tgMessage(9296, CHAT, 42, "/bind"))).status).toBe(200);
    expect((await tgUpdate(tgMessage(9303, CHAT, 42, "现在进展如何"))).status).toBe(200);
    let reply: SentMessage | undefined;
    for (let i = 0; i < 80; i++) {
      reply = (await sentTo(CHAT)).filter((m) => m.text.includes("Main：")).at(-1);
      if (reply) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(reply).toBeTruthy();
    expect(reply!.text).toMatch(/【(<code>)?[a-z0-9-]+(<\/code>)?】Main：/);
  });

  it("方向澄清写进项目记录并按新方向重做已有文档", async () => {
    expect((await tgUpdate(tgMessage(9295, CHAT, 42, "/bind"))).status).toBe(200);
    const before = await snapshot("pay-continue");
    const handoffCount = before.handoffs.length;
    const plannerCount = (before.plannerHistory ?? []).length;
    expect(handoffCount).toBeGreaterThan(0);
    expect(
      (await tgUpdate(tgMessage(9304, CHAT, 42, "跑付聚合比价工具 指的是 给大模型做的聚合比价支付平台"))).status,
    ).toBe(200);
    let reply: SentMessage | undefined;
    for (let i = 0; i < 80; i++) {
      reply = (await sentTo(CHAT)).filter((m) => m.text.includes("【调整方向 pay-continue】")).at(-1);
      if (reply) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(reply).toBeTruthy();
    expect(reply!.text).toContain("方向已更新");
    expect(reply!.text).toContain("重做");
    expect(reply!.text).toContain("意图 #");
    // 意图进 Planner 队列（snapshot 可见）
    let s = await snapshot("pay-continue");
    const queued = (s.intents ?? []).filter((i) => i.status === "queued" && i.kind === "direction");
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.at(-1)!.text).toContain("给大模型做的聚合比价支付平台");
    // 新方向写进了项目记录
    expect(s.project.idea).toContain("CEO 方向澄清");
    expect(s.project.idea).toContain("给大模型做的聚合比价支付平台");
    // 重做真实执行：等岗位跑完，planner 有新决策，交接物仍是全套
    for (let i = 0; i < 150 && (s.project.job === "running" || (s.plannerHistory ?? []).length <= plannerCount); i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await snapshot("pay-continue");
    }
    expect(s.project.job).toBe("idle");
    expect((s.plannerHistory ?? []).length).toBeGreaterThan(plannerCount);
    expect(s.handoffs.length).toBe(handoffCount);
    expect(s.project.stage).toBe("feasibility");
    expect(s.pending).toContain("D1"); // 门禁不受重做影响
    // 意图由 Planner 处理完毕后标记完成
    expect((s.intents ?? []).filter((i) => i.kind === "direction" && i.status === "queued")).toHaveLength(0);
    expect((s.intents ?? []).filter((i) => i.kind === "direction" && i.status === "done").length).toBeGreaterThan(0);
    // 重做完成通知推到群里
    let done: SentMessage | undefined;
    for (let i = 0; i < 40; i++) {
      done = (await sentTo(CHAT)).filter((m) => m.text.includes("重做完成") && m.text.includes("pay-continue")).at(-1);
      if (done) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(done).toBeTruthy();
    expect(done!.text).toContain("D1");
  });
});
