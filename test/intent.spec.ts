import { describe, expect, it } from "vitest";
import type { ProjectSummary } from "../src/domain/types";
import { classifyCeoMessage, extractActionableIntents, ruleIntent, ruleMatchProject } from "../src/harness/intent";
import type { LlmEnv } from "../src/llm";

const projects: ProjectSummary[] = [
  { slug: "alert", name: "做一个加密货币插针监控", stage: "operate", createdAt: "", updatedAt: "", idea: "做一个加密货币插针监控" },
  { slug: "llm-harness-smoke", name: "线上冒烟：LLM 决策 harness", stage: "ceo-external", createdAt: "", updatedAt: "", idea: "线上冒烟" },
];

const templateEnv = { LLM_MODE: "template" } as LlmEnv;

describe("CEO 群消息意图识别（规则回退）", () => {
  it("调研/做/想法类消息识别为新想法并提取主题", async () => {
    const d = await classifyCeoMessage(templateEnv, "调研一下跑付平台", projects);
    expect(d.intent.kind).toBe("new-idea");
    if (d.intent.kind === "new-idea") {
      expect(d.intent.topic).toBe("跑付平台");
      expect(d.intent.matchedSlug).toBeNull();
    }
    expect((await classifyCeoMessage(templateEnv, "做个发票机器人", projects)).intent.kind).toBe("new-idea");
    expect((await classifyCeoMessage(templateEnv, "我有个想法：自动写周报", projects)).intent.kind).toBe("new-idea");
  });

  it("纯进展询问识别为查进展，列表消息识别为列项目", async () => {
    expect((await classifyCeoMessage(templateEnv, "现在进展如何", projects)).intent.kind).toBe("progress");
    expect((await classifyCeoMessage(templateEnv, "hi", projects)).intent.kind).toBe("progress");
    expect((await classifyCeoMessage(templateEnv, "项目列表", projects)).intent.kind).toBe("list-projects");
    expect((await classifyCeoMessage(templateEnv, "有哪些项目", projects)).intent.kind).toBe("list-projects");
  });

  it("方向澄清识别为 redirect：写进项目记录并按新方向重做", async () => {
    const d = await classifyCeoMessage(templateEnv, "先不批 D1，跑付平台 指的是 给chat gpt，gemini 等大模型做的跑付平台", [
      { slug: "paofu", name: "跑付平台", stage: "feasibility", createdAt: "", updatedAt: "2026-12-20T06:00:00Z", idea: "调研一下跑付平台" },
      ...projects,
    ]);
    expect(d.intent.kind).toBe("redirect");
    if (d.intent.kind === "redirect") expect(d.intent.matchedSlug).toBe("paofu");
  });

  it("行动指令和同主题请求识别为 continue：续接匹配项目（无匹配时默认最近更新项目）", async () => {
    const start = await classifyCeoMessage(templateEnv, "开始", projects);
    expect(start.intent.kind).toBe("continue");
    if (start.intent.kind === "continue") {
      // 「开始」没点名项目，默认最近更新的项目（这里两个项目 updatedAt 相同，取列表第一个 alert）
      expect(["alert", "llm-harness-smoke"]).toContain(start.intent.matchedSlug);
    }
    const same = await classifyCeoMessage(templateEnv, "继续做加密货币插针的监控提醒", projects);
    expect(same.intent.kind).toBe("continue");
    if (same.intent.kind === "continue") expect(same.intent.matchedSlug).toBe("alert");
    const research = await classifyCeoMessage(templateEnv, "调研一下做一个加密货币插针监控", projects);
    expect(research.intent.kind).toBe("continue");
  });

  it("相似项目匹配：项目名/slug 直接出现，或关键词重合", () => {
    expect(ruleMatchProject("调研一下做一个加密货币插针监控", projects)).toBe("alert");
    expect(ruleMatchProject("看看 alert 项目", projects)).toBe("alert");
    expect(ruleMatchProject("继续做加密货币插针的监控提醒", projects)).toBe("alert");
    expect(ruleMatchProject("调研一下跑付平台", projects)).toBeNull();
  });

  it("通用措辞不算主题相似：新的调研请求不会被带同样措辞的旧项目误吸走", () => {
    const withIdea: ProjectSummary[] = [
      { slug: "paofu", name: "跑付平台", stage: "feasibility", createdAt: "", updatedAt: "", idea: "调研一下跑付平台" },
    ];
    // 「稳定币支付平台」和「跑付平台」只共享「付平/平台」，加上「调研一下」被剔除 → 不算相似
    expect(ruleMatchProject("调研一下稳定币支付平台", withIdea)).toBeNull();
    // 主题确实相同（项目名完整出现）仍匹配
    expect(ruleMatchProject("继续调研跑付平台", withIdea)).toBe("paofu");
  });

  it("工作指令：点名项目 + 具体交付要求（规则回退）", () => {
    const d = ruleIntent("再去详细调研 alert 的详细技术方案", projects);
    expect(d.intent).toEqual({ kind: "work-order", matchedSlug: "alert" });
    const byName = ruleIntent("帮我补充做一个加密货币插针监控的定价数据报告", projects);
    expect(byName.intent).toEqual({ kind: "work-order", matchedSlug: "alert" });
    // 单纯「调研一下某项目」仍是续接/新想法，不是工作指令
    const plain = ruleIntent("调研一下插针监控", projects);
    expect(plain.intent.kind).not.toBe("work-order");
  });

  it("LLM 判定：输出 JSON 时采用；解析失败回退规则", async () => {
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"intent":"new-idea","topic":"跑付平台","matched_slug":"","reason":"没有相似项目"}' } }],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const env = { LLM_MODE: "deepseek", DEEPSEEK_KEY: "k" } as LlmEnv;
    const d = await classifyCeoMessage(env, "调研一下跑付平台", projects, fetcher);
    expect(d.source).toBe("llm");
    expect(d.intent.kind).toBe("new-idea");
    if (d.intent.kind === "new-idea") {
      expect(d.intent.topic).toBe("跑付平台");
      expect(d.intent.matchedSlug).toBeNull();
    }

    const badFetcher = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "这不是 JSON" } }] }), { status: 200 })) as unknown as typeof fetch;
    const fallback = await classifyCeoMessage(env, "调研一下跑付平台", projects, badFetcher);
    expect(fallback.source).toBe("rule-fallback");
    expect(fallback.intent.kind).toBe("new-idea");
  });
});

describe("从交接物提取可行动意图（跨角色意图流）", () => {
  const chat = (content: string) =>
    (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })) as unknown as typeof fetch;
  const env = { LLM_MODE: "deepseek", DEEPSEEK_KEY: "k" } as LlmEnv;

  it("提取 fix/follow-up 意图，过滤非法项", async () => {
    const found = await extractActionableIntents(
      env,
      { roleTitle: "运维", title: "发布检查单", content: "线上 POST /api/scan 返回 502" },
      chat('[{"kind":"fix","text":"线上 /api/scan 502，需要研发修复外部 API 访问"},{"kind":"follow-up","text":"核实 CoinGecko 限流策略"},{"kind":"别的","text":"无效类型"},{"kind":"fix","text":""}]'),
    );
    expect(found).toEqual([
      { kind: "fix", text: "线上 /api/scan 502，需要研发修复外部 API 访问" },
      { kind: "follow-up", text: "核实 CoinGecko 限流策略" },
    ]);
  });

  it("解析失败或模板模式返回空，不阻塞流程", async () => {
    expect(await extractActionableIntents(env, { roleTitle: "运维", title: "x", content: "y" }, chat("不是 JSON"))).toEqual([]);
    expect(
      await extractActionableIntents({ LLM_MODE: "template" } as LlmEnv, { roleTitle: "运维", title: "x", content: "y" }),
    ).toEqual([]);
  });
});
