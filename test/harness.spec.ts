import { describe, expect, it } from "vitest";
import { HANDOFFS } from "../src/domain/catalog";
import { EMPTY_ENGINEERING, type Decision } from "../src/domain/types";
import { replyToCeo, reportToCeo } from "../src/harness/main";
import { describeHarness, explainPlan, legalPlans, nextHandoff, planNext, type PlannerInput } from "../src/harness/planner";
import { MAIN_AGENT, PLANNER_AGENT, WORKERS, workerById } from "../src/harness/registry";

const d1 = (outcome: string): Decision => ({
  id: "D1",
  outcome,
  note: "CEO 原文",
  decidedAt: new Date().toISOString(),
  recordedBy: "ceo-console",
});

const feasibility = new Set(["idea-card", "competitor-research", "watchlist", "baseline", "feasibility"]);

function input(p: Partial<PlannerInput> & Pick<PlannerInput, "stage" | "present">): PlannerInput {
  return {
    decisions: [],
    engineering: { ...EMPTY_ENGINEERING },
    testVerdict: "未测试",
    ...p,
  };
}

describe("worker 注册表可扩展", () => {
  it("至少包含 CEO 点名的角色，且每人都有提示词和工具", () => {
    for (const id of ["product", "engineering", "qa", "growth", "sales", "ops", "marketing"]) {
      const w = workerById(id);
      expect(w, id).toBeTruthy();
      expect(w!.prompt.length).toBeGreaterThan(10);
      expect(w!.tools.length).toBeGreaterThan(0);
    }
    expect(WORKERS.every((w) => w.prompt && w.tools.length)).toBe(true);
    expect(MAIN_AGENT.prompt.length).toBeGreaterThan(20);
    expect(PLANNER_AGENT.prompt.length).toBeGreaterThan(20);
    const prompts = [MAIN_AGENT.prompt, PLANNER_AGENT.prompt, ...WORKERS.map((w) => w.prompt)].join("\n");
    expect(prompts).not.toMatch(/test-ceo-token|test-cursor-key|test-github-token|test-x-token|DEEPSEEK_KEY|sk-/);
    expect(workerById("marketing")!.tools).toContain("x-post");
  });

  it("每份交接物都归属已注册的 worker，planner 不写死角色名单", () => {
    for (const h of HANDOFFS) expect(workerById(h.role), h.key).toBeTruthy();
  });
});

describe("planner 按进展派工", () => {
  it("intake 先派产品经理写想法卡", () => {
    const plan = planNext(input({ stage: "intake", present: new Set() }));
    expect(plan).toMatchObject({ kind: "handoff", workerId: "product", key: "idea-card" });
  });

  it("可行性阶段按依赖派调研，再回到产品经理；监控不在可行性阶段", () => {
    expect(nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card"]) }))?.role).toBe("research");
    expect(nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card", "competitor-research"]) }))?.key).toBe("feasibility");
    expect(
      nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card", "competitor-research", "feasibility"]) })),
    ).toBeNull();
  });

  it("运营阶段才建立竞品长期监控：名单→基线→周报", () => {
    const base = { stage: "operate" as const, decisions: [d1("做")] };
    expect(nextHandoff(input({ ...base, present: new Set(["idea-card", "competitor-research", "feasibility"]) }))?.key).toBe("watchlist");
    expect(
      nextHandoff(input({ ...base, present: new Set(["idea-card", "competitor-research", "watchlist"]) }))?.key,
    ).toBe("baseline");
    expect(
      nextHandoff(input({ ...base, present: new Set(["idea-card", "competitor-research", "watchlist", "baseline"]) }))?.key,
    ).toBe("weekly-report");
    expect(
      nextHandoff(
        input({ ...base, present: new Set(["idea-card", "competitor-research", "watchlist", "baseline", "weekly-report"]) }),
      ),
    ).toBeNull();
    // 未上线运营（还在可行性）不派监控
    expect(
      nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card", "competitor-research", "feasibility"]) })),
    ).toBeNull();
  });

  it("可行性完成后停下来等 CEO，不派研发", () => {
    const plan = planNext(input({ stage: "feasibility", present: feasibility }));
    expect(plan.kind).toBe("wait-ceo");
    if (plan.kind === "wait-ceo") expect(plan.pending).toEqual(["D1"]);
  });

  it("没有 D1「做」时不会进入 build 派工", () => {
    const plan = planNext(input({ stage: "feasibility", present: feasibility, decisions: [d1("只验证先不开发")] }));
    expect(plan.kind).not.toBe("handoff");
    expect(plan.kind).not.toBe("engineering-start");
  });

  it("D1 批准后先派产品经理写需求，市场角色在需求之后才上场", () => {
    const afterD1 = input({
      stage: "build",
      present: feasibility,
      decisions: [d1("做")],
    });
    expect(planNext(afterD1)).toMatchObject({ kind: "handoff", workerId: "product", key: "requirements-acceptance" });
    const afterReq = input({
      stage: "build",
      present: new Set([...feasibility, "requirements-acceptance"]),
      decisions: [d1("做")],
    });
    const next = nextHandoff(afterReq);
    expect(next?.key).not.toBe("marketing-plan");
    const readyMarketing = nextHandoff(
      input({
        stage: "build",
        present: new Set([...feasibility, "requirements-acceptance", "engineering-delivery", "test-report", "release-checklist", "environment-rollback", "ads-plan", "creative-drafts", "budget-request", "sales-handbook", "demo-script", "quote-draft", "lead-table", "weekly-report"]),
        decisions: [d1("做")],
      }),
    );
    expect(readyMarketing).toMatchObject({ role: "marketing", key: "marketing-plan" });
  });

  it("build 草稿齐且研发未开始时，planner 派研发流水线", () => {
    const present = new Set(HANDOFFS.filter((h) => h.stage !== "intake" && h.stage !== "feasibility").map((h) => h.key).concat([...feasibility]));
    const plan = planNext(input({ stage: "ceo-external", present, decisions: [d1("做")] }));
    expect(plan.kind).toBe("engineering-start");
  });

  it("研发取消且未到重试上限时回炉，达到上限后停下来等 CEO", () => {
    const present = new Set(HANDOFFS.map((h) => h.key));
    const failed = { ...EMPTY_ENGINEERING, status: "failed" as const, reason: "Cursor 运行结束：CANCELLED", retries: 1 };
    expect(planNext(input({ stage: "ceo-external", present, decisions: [d1("做")], engineering: failed }))).toMatchObject({
      kind: "engineering-start",
    });
    const exhausted = planNext(
      input({
        stage: "ceo-external",
        present,
        decisions: [d1("做")],
        engineering: { ...failed, retries: 3 },
      }),
    );
    expect(exhausted.kind).toBe("wait-ceo");
    if (exhausted.kind === "wait-ceo") expect(exhausted.report).toContain("研发多次失败，需要 CEO 决定是否继续");
  });

  it("研发写代码时跟踪 engineering；合并后等测试", () => {
    const present = new Set(HANDOFFS.map((h) => h.key));
    expect(
      planNext(input({ stage: "ceo-external", present, decisions: [d1("做")], engineering: { ...EMPTY_ENGINEERING, status: "coding" } })),
    ).toMatchObject({ kind: "track", workerId: "engineering" });
    expect(
      planNext(input({ stage: "ceo-external", present, decisions: [d1("做")], engineering: { ...EMPTY_ENGINEERING, status: "testing" } })),
    ).toMatchObject({ kind: "wait-worker", workerId: "qa" });
  });
});

describe("控制台能看出分工", () => {
  it("describeHarness 列出 main、planner 和全部 worker", () => {
    const view = describeHarness(
      { stage: "feasibility", job: "idle", jobLabel: null, currentWorker: null, testVerdict: "未测试" },
      input({ stage: "feasibility", present: feasibility }),
    );
    expect(view.main.id).toBe("main");
    expect(view.planner.id).toBe("planner");
    expect(view.workers.map((w) => w.id)).toEqual(WORKERS.map((w) => w.id));
    expect(view.main.status).toBe("waiting");
  });

  it("Main 在门禁处向 CEO 汇报并标明等待批准", () => {
    const report = reportToCeo(
      {
        slug: "x",
        name: "示例",
        idea: "想法",
        stage: "feasibility",
        createdAt: "",
        updatedAt: "",
        job: "idle",
        jobLabel: null,
        lastError: null,
        currentWorker: null,
        testVerdict: "未测试",
        notionPageId: null,
      },
      input({ stage: "feasibility", present: feasibility }),
    );
    expect(report.waitingForCeo).toBe(true);
    expect(report.summary).toContain("D1");
  });
});

describe("Planner 决策过程可展示", () => {
  it("intake 时写明需求、目标、进展、下一步 worker 和原因", () => {
    const reasoning = explainPlan(input({ stage: "intake", present: new Set() }), {
      name: "发票催收提醒",
      idea: "给小微企业财务用，自动提醒客户逾期发票。",
    });
    expect(reasoning.requirements).toContain("发票催收提醒");
    expect(reasoning.requirements).toContain("逾期发票");
    expect(reasoning.goals).toContain("想法卡");
    expect(reasoning.nextWorkerId).toBe("product");
    expect(reasoning.nextWorkerTitle).toBe("产品经理");
    expect(reasoning.nextAction).toContain("想法卡");
    expect(reasoning.why).toContain("产品经理");
    expect(reasoning.planKind).toBe("handoff");
  });

  it("可行性完成后说明为何停下来等 CEO，而不是派研发", () => {
    const reasoning = explainPlan(input({ stage: "feasibility", present: feasibility }), {
      name: "示例",
      idea: "想法",
    });
    expect(reasoning.planKind).toBe("wait-ceo");
    expect(reasoning.nextWorkerId).toBeNull();
    expect(reasoning.why).toContain("D1");
    expect(reasoning.progress).toContain("可行性备忘录");
  });
});

describe("Main 对话回复", () => {
  it("回复里包含进展、待批准事项和下一步；门禁话术只在 CEO 想用聊天拍板时出现", () => {
    const project = {
      slug: "x",
      name: "示例",
      idea: "想法",
      stage: "feasibility" as const,
      createdAt: "",
      updatedAt: "",
      job: "idle" as const,
      jobLabel: null,
      lastError: null,
      currentWorker: null,
      testVerdict: "未测试" as const,
      notionPageId: null,
    };
    const base = input({ stage: "feasibility", present: feasibility });
    const plain = replyToCeo(project, base, "现在怎么样了");
    expect(plain).toContain("收到：「现在怎么样了」");
    expect(plain).toContain("进展：");
    expect(plain).toContain("待你批准");
    expect(plain).toContain("D1");
    expect(plain).toContain("下一步：");
    expect(plain).toContain("研发：");
    // 普通消息（进展询问/工作指令）不说「对话不能代替门禁」，只告知哪里可以批
    expect(plain).not.toContain("对话不能代替门禁");
    expect(plain).toContain("可在 Telegram 群点按钮");
    const order = replyToCeo(project, base, "再去详细调研一下技术方案");
    expect(order).not.toContain("对话不能代替门禁");
    // CEO 想用聊天直接批准时，明确对话不能代替门禁
    const approve = replyToCeo(project, base, "批准 D1，开始做吧");
    expect(approve).toContain("对话不能代替门禁");
  });

  it("研发失败时回复写出取消原因、重试和 PR，而不是只复述门禁", () => {
    const project = {
      slug: "alert",
      name: "做一个加密货币插针监控",
      idea: "做一个加密货币插针监控",
      stage: "ceo-external" as const,
      createdAt: "",
      updatedAt: "",
      job: "idle" as const,
      jobLabel: null,
      lastError: "研发失败：Cursor 运行结束：CANCELLED",
      currentWorker: null,
      testVerdict: "未测试" as const,
      notionPageId: null,
    };
    const text = replyToCeo(
      project,
      input({
        stage: "ceo-external",
        present: new Set(HANDOFFS.map((h) => h.key)),
        decisions: [d1("做")],
        engineering: {
          ...EMPTY_ENGINEERING,
          status: "failed",
          runStatus: "CANCELLED",
          reason: "Cursor 运行结束：CANCELLED",
          retries: 1,
          prUrl: "https://github.com/mon2026/alert-test/pull/1",
        },
      }),
      "研发怎么样了",
    );
    expect(text).toContain("CANCELLED");
    expect(text).toContain("https://github.com/mon2026/alert-test/pull/1");
    expect(text).toContain("重试 1 次");
    expect(text).not.toContain("需要 CEO 决定 D2");
  });

  it("研发失败回复里同一错误原因只出现一次，不刷屏", () => {
    const reason =
      "Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits";
    const project = {
      slug: "llm-harness-smoke",
      name: "线上冒烟：LLM 决策 harness",
      idea: "线上冒烟",
      stage: "ceo-external" as const,
      createdAt: "",
      updatedAt: "",
      job: "idle" as const,
      jobLabel: null,
      lastError: `研发失败：${reason}；已重试 0/3`,
      currentWorker: null,
      testVerdict: "未测试" as const,
      notionPageId: null,
    };
    const text = replyToCeo(
      project,
      input({
        stage: "ceo-external",
        present: new Set(HANDOFFS.map((h) => h.key)),
        decisions: [d1("做")],
        engineering: { ...EMPTY_ENGINEERING, status: "failed", reason, retries: 0 },
      }),
      "调研一下跑付平台",
    );
    // 线上事故：同一段错误 + 文档链接在一条回复里重复了 4 次。现在只允许一次。
    expect(text.split(reason).length - 1).toBe(1);
    expect(text.match(/developers\.cloudflare\.com/g)?.length).toBe(1);
    expect(text).toContain("回炉重试");
  });
});

describe("工作指令：CEO 的具体工作要求直接派岗执行", () => {
  const present = new Set(["idea-card", "competitor-research", "feasibility"]);
  const base = { stage: "feasibility" as const, present };
  const order = (text: string, seq = 1) => ({ seq, at: "", fromActor: "ceo-telegram", kind: "work-order" as const, text, status: "queued" as const });

  it("排队的工作指令 → intent-work 派岗，阶段内调研不需要门禁", () => {
    const plan = planNext(input({ ...base, slug: "alert", intents: [order("再去详细调研 alert 的详细技术方案")] }));
    expect(plan.kind).toBe("intent-work");
    if (plan.kind === "intent-work") {
      expect(plan.intentSeq).toBe(1);
      expect(plan.workerId).toBe("engineering"); // 技术/方案类给研发
      expect(plan.title).toBe("详细技术方案（工作指令）"); // 请求措辞清理干净，无「再/调研」残留
    }
  });

  it("按指令内容选岗：竞品/数据类给调研，其余给产品经理", () => {
    const research = planNext(input({ ...base, intents: [order("补充 alert 的竞品定价数据", 2)] }));
    expect(research.kind).toBe("intent-work");
    if (research.kind === "intent-work") expect(research.workerId).toBe("research");
    const product = planNext(input({ ...base, intents: [order("给 alert 写一份用户访谈提纲", 3)] }));
    expect(product.kind).toBe("intent-work");
    if (product.kind === "intent-work") expect(product.workerId).toBe("product");
  });

  it("已完成的指令不再触发；follow-up/fix 意图不触发 intent-work", () => {
    const done = { ...order("再去详细调研 alert 的详细技术方案"), status: "done" as const };
    expect(planNext(input({ ...base, intents: [done] })).kind).not.toBe("intent-work");
    const followUp = { ...order("跟进核实竞品动向"), kind: "follow-up" as const };
    expect(planNext(input({ ...base, intents: [followUp] })).kind).not.toBe("intent-work");
  });
});

describe("跨角色意图流：修复意图交 Planner 规划", () => {  const present = new Set(HANDOFFS.map((h) => h.key));
  const deployed = {
    stage: "operate" as const,
    present,
    decisions: [
      d1("做"),
      { id: "D2" as const, outcome: "批准", note: "上线", decidedAt: "", recordedBy: "ceo-console" as const },
    ],
    engineering: {
      ...EMPTY_ENGINEERING,
      status: "test-passed" as const,
      repoUrl: "https://github.com/mon2026/alert-test",
      deployUrl: "https://alert.moncici.workers.dev",
      publicUrl: "https://alert.moncici.workers.dev",
      cursorAgentId: "agent-123",
    },
    testVerdict: "通过" as const,
  };
  const fixIntent = { seq: 3, at: "", fromActor: "ops", kind: "fix" as const, text: "线上报错：/api/scan 502", status: "queued" as const };

  it("已上线项目的修复意图：Planner 跨角色派研发修复", () => {
    const plan = planNext(input({ ...deployed, intents: [fixIntent] }));
    expect(plan.kind).toBe("intent-fix");
    if (plan.kind === "intent-fix") {
      expect(plan.intentSeq).toBe(3);
      expect(plan.report).toContain("交回研发修复");
    }
    expect(legalPlans(input({ ...deployed, intents: [fixIntent] }))).toContainEqual(
      expect.objectContaining({ kind: "intent-fix", intentSeq: 3 }),
    );
  });

  it("未上线、研发忙或 follow-up 意图不触发 intent-fix", () => {
    expect(planNext(input({ ...deployed, intents: [{ ...fixIntent, kind: "follow-up" }] })).kind).not.toBe("intent-fix");
    const notDeployed = { ...deployed, engineering: { ...deployed.engineering, publicUrl: null } };
    expect(planNext(input({ ...notDeployed, intents: [fixIntent] })).kind).not.toBe("intent-fix");
    const coding = { ...deployed, engineering: { ...deployed.engineering, status: "coding" as const } };
    expect(planNext(input({ ...coding, intents: [fixIntent] })).kind).not.toBe("intent-fix");
    const noD2 = { ...deployed, decisions: [d1("做")] };
    expect(planNext(input({ ...noD2, intents: [fixIntent] })).kind).not.toBe("intent-fix");
  });
});

describe("对外动作失败后 Planner 回炉", () => {
  const present = new Set(HANDOFFS.map((h) => h.key));
  const approved = {
    stage: "operate" as const,
    present,
    decisions: [d1("做"), { id: "D2" as const, outcome: "批准", note: "上线", decidedAt: "", recordedBy: "ceo-console" as const }],
    engineering: {
      ...EMPTY_ENGINEERING,
      status: "test-passed" as const,
      repoUrl: "https://github.com/mon2026/alert-test",
      deployUrl: "https://alert.moncici.workers.dev",
    },
    testVerdict: "通过" as const,
  };
  const failedDeploy = {
    kind: "public_deploy" as const,
    status: "failed" as const,
    executed: false,
    message: "GitHub 写入 mon2026/alert-test/.github/workflows/public-deploy.yml 失败（404）：Not Found",
    url: null,
    at: "",
    retries: 1,
    lastError: "公开部署失败：GitHub 写入 mon2026/alert-test/.github/workflows/public-deploy.yml 失败（404）：Not Found",
    action: "公开部署",
  };

  it("D2 失败且未到上限时规划自动修正重试", () => {
    const plan = planNext(input({ ...approved, executions: { public_deploy: failedDeploy } }));
    expect(plan).toMatchObject({ kind: "track", workerId: "ops" });
    if (plan.kind === "track") {
      expect(plan.activity).toContain("自动修正后重试");
      expect(plan.activity).toContain("404");
      expect(plan.activity).toContain("1/3");
    }
  });

  it("手动重试把计数刷到上限之外时，展示按上限封顶（不显示 4/3）", () => {
    const plan = planNext(input({ ...approved, executions: { public_deploy: { ...failedDeploy, retries: 4 } } }));
    expect(plan.kind).toBe("wait-ceo");
    if (plan.kind === "wait-ceo") {
      expect(plan.report).toContain("已重试 3/3");
      expect(plan.report).not.toContain("4/3");
    }
  });

  it("重试到上限后升级给 CEO，并说明失败原因", () => {
    const plan = planNext(input({ ...approved, executions: { public_deploy: { ...failedDeploy, retries: 3 } } }));
    expect(plan.kind).toBe("wait-ceo");
    if (plan.kind === "wait-ceo") {
      expect(plan.report).toContain("公开部署失败");
      expect(plan.report).toContain("404");
      expect(plan.report).toContain("需要 CEO");
    }
  });

  const failedTweet = (lastError: string) => ({
    kind: "social_post:x" as const,
    status: "failed" as const,
    executed: false,
    message: lastError,
    url: null,
    at: "",
    retries: 3,
    lastError,
    action: "在推特发帖",
  });
  const withD6 = [
    ...approved.decisions,
    { id: "D6" as const, outcome: "批准", note: "同意发帖", decidedAt: "", recordedBy: "ceo-console" as const },
  ];

  it("推特 402 额度不足升级 CEO 时提示充值，不再误导配置令牌", () => {
    const plan = planNext(
      input({
        ...approved,
        decisions: withD6,
        executions: {
          "social_post:x": failedTweet("推特发帖失败：X API 额度不足：X 已改为预付 credits 计费，请到 console.x.com 充值后重试"),
        },
      }),
    );
    expect(plan.kind).toBe("wait-ceo");
    if (plan.kind === "wait-ceo") {
      expect(plan.report).toContain("额度不足");
      expect(plan.report).toContain("充值");
      expect(plan.report).toContain("已重试 3/3");
      expect(plan.report).not.toContain("配置 secret X_ACCESS_TOKEN");
    }
  });

  it("缺少 X_ACCESS_TOKEN 失败时仍提示配置令牌", () => {
    const plan = planNext(
      input({
        ...approved,
        decisions: withD6,
        executions: {
          "social_post:x": failedTweet(
            "推特发帖失败：缺少 X_ACCESS_TOKEN（X API v2 用户访问令牌，需 tweet.write；在 https://developer.x.com 申请后写入 Cloudflare Worker secret）。没有接通这些账号或接口，系统不会假装已经执行。",
          ),
        },
      }),
    );
    expect(plan.kind).toBe("wait-ceo");
    if (plan.kind === "wait-ceo") {
      expect(plan.report).toContain("缺少 X_ACCESS_TOKEN");
      expect(plan.report).toContain("配置 secret X_ACCESS_TOKEN");
    }
  });

  it("Main 回复包含对外动作失败原因和重试次数", () => {
    const project = {
      slug: "alert",
      name: "加密货币插针监控",
      idea: "做一个加密货币插针监控",
      stage: "operate" as const,
      createdAt: "",
      updatedAt: "",
      job: "idle" as const,
      jobLabel: null,
      lastError: failedDeploy.lastError,
      currentWorker: null,
      testVerdict: "通过" as const,
      notionPageId: null,
    };
    const text = replyToCeo(project, input({ ...approved, executions: { public_deploy: failedDeploy } }), "上线了吗");
    expect(text).toContain("公开部署");
    expect(text).toContain("404");
    expect(text).toContain("已重试 1 次");
    // 失败原因已在「进展」里说过，不再单独重复一行「上次失败」
    expect(text.split("Not Found").length - 1).toBe(2); // 进展一次 + 对外动作执行结果一次
  });

  it("公开部署成功后不再把旧的 404 说成当前失败", () => {
    const project = {
      slug: "alert",
      name: "加密货币插针监控",
      idea: "做一个加密货币插针监控",
      stage: "operate" as const,
      createdAt: "",
      updatedAt: "",
      job: "idle" as const,
      jobLabel: null,
      lastError: null,
      currentWorker: null,
      testVerdict: "通过" as const,
      notionPageId: null,
    };
    const succeeded = {
      kind: "public_deploy" as const,
      status: "succeeded" as const,
      executed: true,
      message: "公开部署成功：https://alert.moncici.workers.dev。部署工作流未能写入，已改为从项目仓库直接部署。",
      url: "https://alert.moncici.workers.dev",
      at: "",
      lastError: null,
      action: "在 Cloudflare 公开部署",
    };
    const text = replyToCeo(project, input({ ...approved, executions: { public_deploy: succeeded } }), "上线了吗");
    expect(text).toContain("已成功");
    expect(text).toContain("https://alert.moncici.workers.dev");
    expect(text).not.toContain("上次失败");
    expect(text).not.toMatch(/公开部署失败/);
  });
});
