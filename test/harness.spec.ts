import { describe, expect, it } from "vitest";
import { HANDOFFS } from "../src/domain/catalog";
import { EMPTY_ENGINEERING, type Decision } from "../src/domain/types";
import { reportToCeo } from "../src/harness/main";
import { describeHarness, nextHandoff, planNext, type PlannerInput } from "../src/harness/planner";
import { WORKERS, workerById } from "../src/harness/registry";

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

  it("可行性阶段按依赖派调研、监控，再回到产品经理", () => {
    expect(nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card"]) }))?.role).toBe("research");
    expect(nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card", "competitor-research"]) }))?.key).toBe("watchlist");
    expect(
      nextHandoff(input({ stage: "feasibility", present: new Set(["idea-card", "competitor-research", "watchlist", "baseline"]) }))?.key,
    ).toBe("feasibility");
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
