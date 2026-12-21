import { describe, expect, it } from "vitest";
import { EMPTY_ENGINEERING } from "../src/domain/types";
import { completeChat } from "../src/llm";
import { composeMainReply, decidePlanner, decideWorker, matchLegalPlan } from "../src/harness/llm-decide";
import { legalPlans, type PlannerInput } from "../src/harness/planner";
import { MAIN_AGENT, PLANNER_AGENT, workerById } from "../src/harness/registry";

const feasibility = new Set(["idea-card", "competitor-research", "watchlist", "baseline", "feasibility"]);

function input(p: Partial<PlannerInput> & Pick<PlannerInput, "stage" | "present">): PlannerInput {
  return {
    decisions: [],
    engineering: { ...EMPTY_ENGINEERING },
    testVerdict: "未测试",
    ...p,
  };
}

function fakeAi(impl: (model: string, input: { messages: { role: string; content: string }[] }) => unknown): Ai {
  return { run: async (model: string, payload: unknown) => impl(model, payload as { messages: { role: string; content: string }[] }) } as unknown as Ai;
}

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

describe("LLM 决策回退与门禁", () => {
  it("模板模式不调用模型，Planner 回退到规则并写明 D1", async () => {
    let called = false;
    const decided = await decidePlanner(
      { LLM_MODE: "template", AI: fakeAi(() => ((called = true), { response: "{}" })) },
      input({ stage: "feasibility", present: feasibility }),
      { name: "示例", idea: "想法" },
    );
    expect(called).toBe(false);
    expect(decided.source).toBe("rule-fallback");
    expect(decided.plan.kind).toBe("wait-ceo");
    expect(decided.reasoning.why).toContain("D1");
    expect(decided.reasoning.source).toBe("rule-fallback");
  });

  it("模型只能从合法选项里选；非法的开工决定被拒绝并回退", async () => {
    const waiting = input({ stage: "feasibility", present: feasibility });
    expect(legalPlans(waiting).map((p) => p.kind)).toEqual(["wait-ceo"]);
    expect(matchLegalPlan(waiting, { kind: "engineering-start" })).toBeNull();

    let calls = 0;
    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi(() => {
          calls += 1;
          return {
            response: JSON.stringify({
              kind: "engineering-start",
              requirements: "需求",
              goals: "目标",
              progress: "进展",
              nextAction: "直接开工",
              why: "我想跳过门禁",
            }),
          };
        }),
      },
      waiting,
      { name: "示例", idea: "想法" },
    );
    expect(calls).toBe(2);
    expect(decided.source).toBe("rule-fallback");
    expect(decided.plan.kind).toBe("wait-ceo");
    expect(decided.reasoning.why).toContain("D1");
  });

  it("把 intake 误写成 kind 时，按交接物 key 归一到合法 handoff", async () => {
    const intake = input({ stage: "intake", present: new Set() });
    expect(matchLegalPlan(intake, { kind: "intake", key: "idea-card", workerId: "product" })).toMatchObject({
      kind: "handoff",
      key: "idea-card",
    });

    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi((_model, payload) => {
          expect(payload.messages[0]?.content).toContain("handoff、wait-ceo");
          expect(payload.messages[1]?.content).toContain("示例 JSON");
          return {
            response: JSON.stringify({
              kind: "intake",
              key: "idea-card",
              workerId: "product",
              requirements: "线上冒烟测试",
              goals: "验证决策走模型",
              progress: "还没有交接物",
              nextAction: "派产品经理写想法卡",
              why: "intake 阶段还没有想法卡，前置已齐，所以先写想法卡。",
            }),
          };
        }),
      },
      intake,
      { name: "示例", idea: "想法" },
    );
    expect(decided.source).toBe("workers-ai");
    expect(decided.plan).toMatchObject({ kind: "handoff", key: "idea-card" });
    expect(decided.reasoning.why).toContain("想法卡");
    expect(decided.reasoning.source).toBe("workers-ai");
  });

  it("把 planner 误写成 kind 且当前只有一个合法选项时，归一后仍采用模型推理", async () => {
    const waiting = input({ stage: "feasibility", present: feasibility });
    expect(matchLegalPlan(waiting, { kind: "planner", key: "smoke-test", workerId: "planner-agent" })).toMatchObject({
      kind: "wait-ceo",
    });

    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi(() => ({
          response: JSON.stringify({
            kind: "planner",
            key: "smoke-test",
            workerId: "planner-agent",
            requirements: "线上冒烟测试",
            goals: "材料齐了就停下来等 CEO",
            progress: "可行性交接物已经齐了",
            nextAction: "停下来等 CEO 决定 D1",
            why: "可行性材料已经齐，但没有 D1 就不能派研发开工。",
          }),
        })),
      },
      waiting,
      { name: "示例", idea: "想法" },
    );
    expect(decided.source).toBe("workers-ai");
    expect(decided.plan.kind).toBe("wait-ceo");
    expect(decided.reasoning.why).toBe("可行性材料已经齐，但没有 D1 就不能派研发开工。");
  });

  it("planner 这种非法 kind 对不上唯一合法项时先重试，重试给出合法 JSON 后走模型决策", async () => {
    const buildReady = input({
      stage: "build",
      present: new Set(["idea-card", "competitor-research", "watchlist", "baseline", "feasibility", "requirements-acceptance"]),
      decisions: [{ id: "D1", outcome: "做", note: "批准开发", decidedAt: "", recordedBy: "ceo-console" }],
    });
    expect(legalPlans(buildReady).length).toBeGreaterThan(1);
    expect(matchLegalPlan(buildReady, { kind: "planner", key: "smoke-test", workerId: "planner-agent" })).toBeNull();

    let calls = 0;
    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi((_model, payload) => {
          calls += 1;
          if (calls === 1) {
            return {
              response: JSON.stringify({
                kind: "planner",
                key: "smoke-test",
                workerId: "planner-agent",
                requirements: "需求",
                goals: "目标",
                progress: "进展",
                nextAction: "继续",
                why: "我是 planner，所以 kind 写成 planner。",
              }),
            };
          }
          expect(payload.messages[1]?.content).toContain("请重新选择");
          const first = legalPlans(buildReady)[0];
          expect(first?.kind).toBe("handoff");
          return {
            response: JSON.stringify({
              kind: "handoff",
              key: first && first.kind === "handoff" ? first.key : "",
              workerId: first && first.kind === "handoff" ? first.workerId : "",
              requirements: "按已批准需求写清验收",
              goals: "开发前先把需求和计划写齐",
              progress: "D1 已批准，build 交接物还没写",
              nextAction: "派对应 worker 写下一份交接物",
              why: "D1 已批准，下一份前置已齐的交接物还没写，所以先派对应 worker。",
            }),
          };
        }),
      },
      buildReady,
      { name: "示例", idea: "想法" },
    );
    expect(calls).toBe(2);
    expect(decided.source).toBe("workers-ai");
    expect(decided.plan.kind).toBe("handoff");
    expect(decided.reasoning.why).toContain("D1 已批准");
  });

  it("非法 kind 重试后仍然对不上合法选项时，才回退规则", async () => {
    let calls = 0;
    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi(() => {
          calls += 1;
          return {
            response: JSON.stringify({
              kind: "planner",
              key: "smoke-test",
              workerId: "planner-agent",
              requirements: "需求",
              goals: "目标",
              progress: "进展",
              nextAction: "继续",
              why: "仍然没有选出合法步骤。",
            }),
          };
        }),
      },
      input({
        stage: "build",
        present: new Set(["idea-card", "competitor-research", "watchlist", "baseline", "feasibility", "requirements-acceptance"]),
        decisions: [{ id: "D1", outcome: "做", note: "批准开发", decidedAt: "", recordedBy: "ceo-console" }],
      }),
      { name: "示例", idea: "想法" },
    );
    expect(calls).toBe(2);
    expect(decided.source).toBe("rule-fallback");
    expect(decided.reasoning.source).toBe("rule-fallback");
  });

  it("模型给出合法选项和完整推理时，采用模型的为什么", async () => {
    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi((_model, payload) => {
          const user = payload.messages[1]?.content ?? "";
          expect(user).toContain("待批准：D1");
          expect(user).toContain("合法选项");
          expect(payload.messages[0]?.content).toBe(PLANNER_AGENT.prompt);
          return {
            response: JSON.stringify({
              kind: "wait-ceo",
              requirements: "要把逾期发票提醒做清楚",
              goals: "可行性材料齐了就停下来等 CEO",
              progress: "五份可行性交接物已经齐了",
              nextAction: "停下来等 CEO 决定 D1",
              why: "材料已经够判断，但没有 D1 就不能派研发。",
            }),
          };
        }),
      },
      input({ stage: "feasibility", present: feasibility }),
      { name: "示例", idea: "想法" },
    );
    expect(decided.source).toBe("workers-ai");
    expect(decided.plan.kind).toBe("wait-ceo");
    expect(decided.reasoning.why).toBe("材料已经够判断，但没有 D1 就不能派研发。");
    expect(decided.reasoning.model).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  });

  it("Workers AI 失败时 Planner 改用 DeepSeek", async () => {
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  kind: "handoff",
                  key: "idea-card",
                  workerId: "product",
                  requirements: "收成想法卡",
                  goals: "明确给谁用",
                  progress: "还没有交接物",
                  nextAction: "派产品经理写想法卡",
                  why: "intake 的第一份交接物还没写，前置为空，所以先写想法卡。",
                }),
              },
            },
          ],
        }),
      )) as unknown as typeof fetch;
    const decided = await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi(() => {
          throw new Error("quota exceeded");
        }),
        DEEPSEEK_KEY: "ds-secret",
      },
      input({ stage: "intake", present: new Set() }),
      { name: "示例", idea: "想法" },
      fetcher,
    );
    expect(decided.source).toBe("deepseek");
    expect(decided.plan).toMatchObject({ kind: "handoff", key: "idea-card" });
    expect(decided.reasoning.why).toContain("想法卡");
  });

  it("Main 在模板模式回退到规则汇报，并保留门禁提醒", async () => {
    const reply = await composeMainReply(
      { LLM_MODE: "template" },
      project,
      input({ stage: "feasibility", present: feasibility }),
      "现在怎么样了",
      [],
      {
        requirements: "需求",
        goals: "目标",
        progress: "进展",
        nextWorkerId: null,
        nextWorkerTitle: null,
        nextAction: "等 CEO",
        why: "等 D1",
        planKind: "wait-ceo",
      },
    );
    expect(reply.source).toBe("rule-fallback");
    expect(reply.text).toContain("收到：「现在怎么样了」");
    expect(reply.text).toContain("待你批准");
    expect(reply.text).toContain("D1");
  });

  it("Main 用模型回答；模型漏写待批编号时由代码补上门禁提醒", async () => {
    const reply = await composeMainReply(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi((_model, payload) => {
          expect(payload.messages[0]?.content).toBe(MAIN_AGENT.prompt);
          expect(payload.messages[1]?.content).toContain("待批准（由代码判定，不可更改）：D1");
          expect(payload.messages[1]?.content).toContain("研发状态：");
          expect(payload.messages[1]?.content).toContain("Cursor 运行状态：");
          expect(JSON.stringify(payload.messages)).not.toContain("ds-secret");
          return { response: "项目还在可行性阶段，我先把现状说清楚。" };
        }),
        DEEPSEEK_KEY: "ds-secret",
      },
      project,
      input({ stage: "feasibility", present: feasibility }),
      "现在怎么样了",
      [{ from: "ceo", text: "现在怎么样了" }],
      {
        requirements: "需求",
        goals: "目标",
        progress: "进展",
        nextWorkerId: null,
        nextWorkerTitle: null,
        nextAction: "等 CEO",
        why: "等 D1",
        planKind: "wait-ceo",
        source: "workers-ai",
      },
    );
    expect(reply.source).toBe("workers-ai");
    expect(reply.text).toContain("项目还在可行性阶段");
    expect(reply.text).not.toContain("收到：「现在怎么样了」");
    expect(reply.text).toContain("D1");
    // 普通消息（进展询问）不说「对话不能代替门禁」，只补待批清单
    expect(reply.text).not.toContain("对话不能代替门禁");
    expect(reply.text).toContain("可在 Telegram 群点按钮");
  });

  it("CEO 想用聊天拍板时，模型回复由代码补上「对话不能代替门禁」", async () => {
    const reply = await composeMainReply(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi(() => ({ response: "好的，我看你同意了，这就安排。" })),
      },
      project,
      input({ stage: "feasibility", present: feasibility }),
      "批准 D1，开始做吧",
      [{ from: "ceo", text: "批准 D1，开始做吧" }],
      {
        requirements: "需求",
        goals: "目标",
        progress: "进展",
        nextWorkerId: null,
        nextWorkerTitle: null,
        nextAction: "等 CEO",
        why: "等 D1",
        planKind: "wait-ceo",
        source: "workers-ai",
      },
    );
    expect(reply.text).toContain("对话不能代替门禁");
  });

  it("Planner 上下文包含研发失败原因和重试次数", async () => {
    let seen = "";
    await decidePlanner(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi((_model, payload) => {
          seen = payload.messages[1]?.content ?? "";
          return {
            response: JSON.stringify({
              kind: "engineering-start",
              requirements: "继续做插针监控",
              goals: "把研发重新跑起来",
              progress: "Cursor 运行被取消",
              nextAction: "回炉研发",
              why: "上次运行取消且还没到重试上限。",
            }),
          };
        }),
      },
      input({
        stage: "ceo-external",
        present: new Set(["requirements-acceptance", "engineering-delivery"]),
        decisions: [{ id: "D1", outcome: "做", note: "做", decidedAt: "", recordedBy: "ceo-console" }],
        engineering: {
          ...EMPTY_ENGINEERING,
          status: "failed",
          runStatus: "CANCELLED",
          reason: "Cursor 运行结束：CANCELLED",
          retries: 1,
        },
      }),
      { name: "示例", idea: "想法" },
    );
    expect(seen).toContain("研发失败原因：Cursor 运行结束：CANCELLED");
    expect(seen).toContain("研发重试次数：1");
    expect(seen).toContain("Cursor 运行状态：CANCELLED");
  });

  it("worker 决策失败时回退到职责说明，提示词不含密钥", async () => {
    const worker = workerById("product")!;
    const decided = await decideWorker({ LLM_MODE: "template" }, worker, "想法卡", "项目：示例");
    expect(decided.source).toBe("rule-fallback");
    expect(decided.decision).toContain("按职责执行");
    expect(worker.prompt).not.toContain("ds-secret");
  });

  it("completeChat 不把密钥写进提示词", async () => {
    let seen = "";
    const result = await completeChat(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi((_model, payload) => {
          seen = JSON.stringify(payload.messages);
          return { response: "好" };
        }),
        DEEPSEEK_KEY: "ds-secret",
      },
      [
        { role: "system", content: MAIN_AGENT.prompt },
        { role: "user", content: "只根据项目状态回答" },
      ],
    );
    expect(result?.text).toBe("好");
    expect(seen).not.toContain("ds-secret");
  });
});
