import { describe, expect, it } from "vitest";
import { ServiceError } from "../src/engineering";
import { HANDOFF_BY_KEY } from "../src/domain/catalog";
import { deepseekWebSearch, formatSearchResults } from "../src/external/deepseek-search";
import { generateHandoff, type GenerationContext } from "../src/llm";
import type { LlmEnv } from "../src/llm";

const ctx: GenerationContext = {
  slug: "paofu",
  name: "跑付平台",
  idea: "调研一下跑付平台",
  date: "2026-12-20",
  ceoNotes: [],
  previous: [],
};

describe("DeepSeek Search API", () => {
  it("返回结构化搜索结果", async () => {
    const fetcher = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: "跑付平台官网",
              url: "https://example.com/paofu",
              snippet: "跑付是聚合支付平台",
              summary: "跑付提供聚合支付",
              date: "2026-11-01",
            },
            { title: "", url: "https://example.com/bad", snippet: "无标题的被过滤" },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const results = await deepseekWebSearch({ DEEPSEEK_KEY: "k" }, "跑付平台", { fetcher });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ title: "跑付平台官网", url: "https://example.com/paofu" });
    expect(formatSearchResults(results)).toContain("https://example.com/paofu");
    expect(formatSearchResults(results)).toContain("2026-11-01");
  });

  it("缺 key 与 HTTP 错误都明确报错", async () => {
    const noKey = await deepseekWebSearch({}, "x").catch((e) => e);
    expect(noKey).toBeInstanceOf(ServiceError);
    expect(noKey.message).toContain("DEEPSEEK_KEY");
    const fetcher = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    const err = await deepseekWebSearch({ DEEPSEEK_KEY: "bad" }, "x", { fetcher }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.message).toContain("HTTP 401");
  });
});

describe("调研类交接物联网搜索", () => {
  const env = { LLM_MODE: "deepseek", DEEPSEEK_KEY: "k" } as LlmEnv;

  function mockFetcher(calls: { url: string; body: unknown }[], searchStatus = 200) {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/v1/tools/search")) {
        if (searchStatus !== 200) return new Response("quota", { status: searchStatus });
        return new Response(
          JSON.stringify({
            results: [{ title: "跑付平台官网", url: "https://example.com/paofu", snippet: "跑付是聚合支付平台" }],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "# 想法卡\n\n引用 [跑付平台官网](https://example.com/paofu)" } }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
  }

  it("调研交接物生成前先搜索，资料注入 prompt 并要求引用来源", async () => {
    const calls: { url: string; body: any }[] = [];
    const gen = await generateHandoff(env, HANDOFF_BY_KEY.get("idea-card")!, ctx, mockFetcher(calls));
    expect(gen.source).toBe("deepseek");
    expect(gen.warning).not.toContain("联网搜索");
    const search = calls.find((c) => c.url.endsWith("/v1/tools/search"));
    expect(search).toBeTruthy();
    expect(search!.body.query).toContain("跑付平台");
    const chat = calls.find((c) => c.url.endsWith("/chat/completions"));
    expect(chat).toBeTruthy();
    const prompt = chat!.body.messages.map((m: { content: string }) => m.content).join("\n");
    expect(prompt).toContain("跑付平台官网");
    expect(prompt).toContain("https://example.com/paofu");
    expect(prompt).toContain("标注来源");
    expect(gen.content).toContain("https://example.com/paofu");
  });

  it("搜索失败时降级为无搜索生成，流程不中断并记录 warning", async () => {
    const calls: { url: string; body: any }[] = [];
    const gen = await generateHandoff(env, HANDOFF_BY_KEY.get("competitor-research")!, ctx, mockFetcher(calls, 500));
    expect(gen.source).toBe("deepseek");
    expect(gen.content).toContain("https://example.com/paofu");
    expect(gen.warning).toContain("联网搜索失败");
    expect(gen.warning).toContain("HTTP 500");
  });

  it("非调研交接物不搜索", async () => {
    const calls: { url: string; body: any }[] = [];
    const gen = await generateHandoff(env, HANDOFF_BY_KEY.get("requirements-acceptance")!, ctx, mockFetcher(calls));
    expect(gen.source).toBe("deepseek");
    expect(calls.some((c) => c.url.endsWith("/v1/tools/search"))).toBe(false);
  });

  it("模板模式不搜索（本地/测试环境零外部调用）", async () => {
    const calls: { url: string; body: any }[] = [];
    const gen = await generateHandoff(
      { LLM_MODE: "template", DEEPSEEK_KEY: "k" } as LlmEnv,
      HANDOFF_BY_KEY.get("idea-card")!,
      ctx,
      mockFetcher(calls),
    );
    expect(gen.source).toBe("template");
    expect(calls).toHaveLength(0);
  });
});
