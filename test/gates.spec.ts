import { describe, expect, it } from "vitest";
import { HANDOFFS, handoffsForStage } from "../src/domain/catalog";
import {
  GateError,
  assertCanGenerate,
  checkExternalAction,
  pendingCeoDecisions,
  stageAfterDecision,
  stageAfterHandoffs,
  validateDecision,
} from "../src/domain/gates";
import type { Decision, DecisionId } from "../src/domain/types";

const d = (id: DecisionId, outcome: string, limit?: string): Decision => ({
  id,
  outcome,
  note: "CEO 原文",
  limit,
  decidedAt: new Date().toISOString(),
  recordedBy: "ceo-console",
});

const feasibilityDone = new Set(["idea-card", "competitor-research", "watchlist", "baseline", "feasibility"]);

describe("CEO 决定校验", () => {
  it("D1 必须在 feasibility 阶段、可行性备忘录完成后作出", () => {
    expect(() =>
      validateDecision({ stage: "intake", testVerdict: "未测试" }, new Set(), { id: "D1", outcome: "做", note: "x" }),
    ).toThrow(GateError);
    expect(() =>
      validateDecision({ stage: "feasibility", testVerdict: "未测试" }, new Set(["idea-card"]), {
        id: "D1",
        outcome: "做",
        note: "x",
      }),
    ).toThrow("可行性备忘录尚未完成");
    expect(() =>
      validateDecision({ stage: "feasibility", testVerdict: "未测试" }, feasibilityDone, {
        id: "D1",
        outcome: "做",
        note: "批准",
      }),
    ).not.toThrow();
  });

  it("没有 CEO 原文视为未批准", () => {
    expect(() =>
      validateDecision({ stage: "feasibility", testVerdict: "未测试" }, feasibilityDone, {
        id: "D1",
        outcome: "做",
        note: "  ",
      }),
    ).toThrow("CEO 原文");
  });

  it("结论必须是该决定允许的选项", () => {
    expect(() =>
      validateDecision({ stage: "feasibility", testVerdict: "未测试" }, feasibilityDone, {
        id: "D1",
        outcome: "批准",
        note: "x",
      }),
    ).toThrow("只能选");
  });

  it("D2/D3/D4 只能在 ceo-external 之后作出", () => {
    for (const id of ["D2", "D3", "D4"] as const) {
      expect(() =>
        validateDecision({ stage: "build", testVerdict: "通过" }, feasibilityDone, {
          id,
          outcome: "批准",
          note: "x",
          limit: "100",
        }),
      ).toThrow("ceo-external");
    }
  });

  it("测试未通过不能批准公开上线，但可以记录不批准", () => {
    const p = { stage: "ceo-external" as const, testVerdict: "未测试" as const };
    expect(() => validateDecision(p, feasibilityDone, { id: "D2", outcome: "批准", note: "x" })).toThrow("测试");
    expect(() => validateDecision(p, feasibilityDone, { id: "D2", outcome: "不批准", note: "x" })).not.toThrow();
    expect(() =>
      validateDecision({ ...p, testVerdict: "通过" }, feasibilityDone, { id: "D2", outcome: "批准", note: "x" }),
    ).not.toThrow();
  });

  it("批准投放必须写预算上限，批准报价必须写价格边界", () => {
    const p = { stage: "ceo-external" as const, testVerdict: "未测试" as const };
    expect(() => validateDecision(p, feasibilityDone, { id: "D3", outcome: "批准", note: "x" })).toThrow("预算上限");
    expect(() => validateDecision(p, feasibilityDone, { id: "D4", outcome: "批准", note: "x" })).toThrow("价格");
    expect(() =>
      validateDecision(p, feasibilityDone, { id: "D3", outcome: "批准", note: "x", limit: "500 元" }),
    ).not.toThrow();
  });

  it("停止后的项目不再接受决定", () => {
    expect(() =>
      validateDecision({ stage: "stopped", testVerdict: "未测试" }, feasibilityDone, {
        id: "D5",
        outcome: "继续",
        note: "x",
      }),
    ).toThrow("已停止");
  });
});

describe("阶段推进", () => {
  it("D1 的四种结论", () => {
    expect(stageAfterDecision("feasibility", { id: "D1", outcome: "做", note: "" })).toBe("build");
    expect(stageAfterDecision("feasibility", { id: "D1", outcome: "不做", note: "" })).toBe("stopped");
    expect(stageAfterDecision("feasibility", { id: "D1", outcome: "改方向", note: "" })).toBe("feasibility");
    expect(stageAfterDecision("feasibility", { id: "D1", outcome: "只验证先不开发", note: "" })).toBe("feasibility");
  });

  it("批准至少一项对外动作才进入 operate", () => {
    expect(stageAfterDecision("ceo-external", { id: "D2", outcome: "不批准", note: "" })).toBe("ceo-external");
    expect(stageAfterDecision("ceo-external", { id: "D4", outcome: "批准", note: "" })).toBe("operate");
  });

  it("D5 停止和转向", () => {
    expect(stageAfterDecision("operate", { id: "D5", outcome: "停止", note: "" })).toBe("stopped");
    expect(stageAfterDecision("build", { id: "D5", outcome: "转向", note: "" })).toBe("feasibility");
    expect(stageAfterDecision("build", { id: "D5", outcome: "继续", note: "" })).toBe("build");
  });

  it("交接物齐套才自动推进", () => {
    expect(stageAfterHandoffs("intake", new Set())).toBe("intake");
    expect(stageAfterHandoffs("intake", new Set(["idea-card"]))).toBe("feasibility");
    const someBuild = new Set(["requirements-acceptance"]);
    expect(stageAfterHandoffs("build", someBuild)).toBe("build");
    const allBuild = new Set(handoffsForStage("build").map((h) => h.key));
    expect(stageAfterHandoffs("build", allBuild)).toBe("ceo-external");
  });

  it("改方向或转向后重新等待 D1", () => {
    expect(pendingCeoDecisions("feasibility", feasibilityDone, [])).toEqual(["D1"]);
    expect(pendingCeoDecisions("feasibility", feasibilityDone, [d("D1", "改方向")])).toEqual(["D1"]);
    expect(pendingCeoDecisions("feasibility", feasibilityDone, [d("D1", "只验证先不开发")])).toEqual([]);
    expect(pendingCeoDecisions("feasibility", feasibilityDone, [d("D1", "做"), d("D5", "转向")])).toEqual(["D1"]);
    expect(pendingCeoDecisions("ceo-external", feasibilityDone, [d("D1", "做"), d("D3", "不批准")])).toEqual([]);
    expect(
      pendingCeoDecisions("ceo-external", feasibilityDone, [d("D1", "做"), d("D3", "不批准")], {
        engineeringStatus: "coding",
        testVerdict: "未测试",
      }),
    ).toEqual([]);
    expect(
      pendingCeoDecisions("ceo-external", feasibilityDone, [d("D1", "做"), d("D3", "不批准")], {
        engineeringStatus: "test-passed",
        testVerdict: "通过",
      }),
    ).toEqual(["D2", "D4"]);
    expect(
      pendingCeoDecisions("ceo-external", feasibilityDone, [d("D1", "做")], {
        engineeringStatus: "failed",
        engineeringRetries: 3,
        testVerdict: "未测试",
      }),
    ).toEqual(["D5"]);
  });
});

describe("岗位派工门禁", () => {
  it("没有 D1「做」时 build 阶段任何岗位都不能开工", () => {
    expect(() => assertCanGenerate({ stage: "build" }, [], "build")).toThrow("CEO 尚未批准开发");
    expect(() => assertCanGenerate({ stage: "build" }, [d("D1", "改方向")], "build")).toThrow("CEO 尚未批准开发");
    expect(() => assertCanGenerate({ stage: "feasibility" }, [d("D1", "做")], "build")).toThrow();
    expect(() => assertCanGenerate({ stage: "build" }, [d("D1", "做")], "build")).not.toThrow();
  });

  it("后一次决定覆盖前一次", () => {
    expect(() => assertCanGenerate({ stage: "build" }, [d("D1", "做"), d("D1", "不做")], "build")).toThrow();
  });

  it("停止的项目不再派工", () => {
    expect(() => assertCanGenerate({ stage: "stopped" }, [d("D1", "做")], "build")).toThrow("已停止");
  });

  it("每个 build 交接物都归属一个岗位，研发只出计划草稿；监控类交接物归属运营阶段", () => {
    const roles = new Set(handoffsForStage("build").map((h) => h.role));
    for (const r of ["product", "engineering", "qa", "ops", "growth", "sales", "marketing"]) expect(roles.has(r)).toBe(true);
    expect(roles.has("monitor")).toBe(false); // 竞品长期监控移到 operate
    const operateRoles = new Set(handoffsForStage("operate").map((h) => h.role));
    expect(operateRoles.has("monitor")).toBe(true);
    expect(handoffsForStage("operate").map((h) => h.key)).toEqual(["watchlist", "baseline", "weekly-report"]);
    const eng = HANDOFFS.find((h) => h.key === "engineering-delivery")!;
    expect(eng.guidance).toContain("不得编造仓库 URL");
  });
});

describe("对外动作门禁", () => {
  const ext = { stage: "ceo-external" as const, testVerdict: "未测试" as const };

  it("未批准一律拒绝", () => {
    for (const kind of ["public_deploy", "ad_spend", "external_quote", "social_post:x", "social_post:reddit"] as const) {
      expect(checkExternalAction(ext, [d("D1", "做")], kind).allowed).toBe(false);
    }
  });

  it("feasibility 和 build 阶段即使有批准记录也拒绝", () => {
    expect(checkExternalAction({ stage: "build", testVerdict: "通过" }, [d("D3", "批准", "1")], "ad_spend").allowed).toBe(
      false,
    );
  });

  it("批准后才放行，且只看对应编号", () => {
    const history = [d("D3", "批准", "500")];
    expect(checkExternalAction(ext, history, "ad_spend").allowed).toBe(true);
    expect(checkExternalAction(ext, history, "external_quote").allowed).toBe(false);
    expect(checkExternalAction(ext, history, "public_deploy").allowed).toBe(false);
  });

  it("公开部署还要求测试通过", () => {
    expect(checkExternalAction(ext, [d("D2", "批准")], "public_deploy").allowed).toBe(false);
    expect(checkExternalAction({ ...ext, testVerdict: "通过" }, [d("D2", "批准")], "public_deploy").allowed).toBe(true);
  });

  it("社媒发帖逐渠道门禁：要对应渠道批准且测试通过；未开启的渠道拒绝", () => {
    expect(checkExternalAction({ ...ext, testVerdict: "通过" }, [d("D1", "做")], "social_post:x").allowed).toBe(false);
    expect(checkExternalAction(ext, [d("D6", "批准")], "social_post:x").allowed).toBe(false);
    expect(checkExternalAction({ ...ext, testVerdict: "通过" }, [d("D6", "批准")], "social_post:x").allowed).toBe(true);
    // D6 只放行推特，不放行 Reddit
    expect(checkExternalAction({ ...ext, testVerdict: "通过" }, [d("D6", "批准")], "social_post:reddit").allowed).toBe(false);
    expect(checkExternalAction({ ...ext, testVerdict: "通过" }, [d("D7", "批准")], "social_post:reddit").allowed).toBe(true);
    // 项目关闭了渠道后即使批准过也拒绝
    expect(checkExternalAction({ ...ext, testVerdict: "通过", socialChannels: ["x"] }, [d("D7", "批准")], "social_post:reddit").allowed).toBe(false);
    expect(checkExternalAction({ ...ext, testVerdict: "通过", socialChannels: ["x"] }, [d("D6", "批准")], "social_post:x").allowed).toBe(true);
  });

  it("撤回批准后重新拒绝", () => {
    expect(checkExternalAction(ext, [d("D4", "批准", "99"), d("D4", "不批准")], "external_quote").allowed).toBe(false);
  });
});
