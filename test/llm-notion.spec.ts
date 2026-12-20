import { describe, expect, it } from "vitest";
import { HANDOFF_BY_KEY } from "../src/domain/catalog";
import { buildPrompt, fillTemplate, generateHandoff, type GenerationContext } from "../src/llm";
import { NotionClient, markdownToBlocks, notionEnabled } from "../src/notion";

const ctx: GenerationContext = {
  slug: "invoice-reminder",
  name: "发票催收提醒",
  idea: "给小微企业财务用，自动提醒逾期发票。",
  date: "2026-12-19",
  ceoNotes: [],
  previous: [{ title: "想法卡", content: "# 想法卡\n给谁用：小微企业财务" }],
};
const def = HANDOFF_BY_KEY.get("competitor-research")!;

function fakeAi(impl: (model: string, input: unknown) => unknown): Ai {
  return { run: async (model: string, input: unknown) => impl(model, input) } as unknown as Ai;
}

describe("交接物生成", () => {
  it("模板填入本项目 slug、名称和日期", () => {
    const md = fillTemplate(def, ctx);
    expect(md).toContain("`invoice-reminder`");
    expect(md).toContain("想法名称：发票催收提醒");
    expect(md).toContain("2026-12-19");
    expect(md).not.toContain("<slug>");
  });

  it("提示词包含岗位、项目隔离、CEO 铁律和不得编造来源", () => {
    const { system, user } = buildPrompt(def, ctx);
    expect(system).toContain("竞品调研");
    expect(system).toContain("invoice-reminder");
    expect(system).toContain("不得公开部署");
    expect(user).toContain("待核实");
    expect(user).toContain("给小微企业财务用");
    expect(user).toContain("想法卡");
  });

  it("模板模式不调用模型", async () => {
    let called = false;
    const r = await generateHandoff({ LLM_MODE: "template", AI: fakeAi(() => ((called = true), {})) }, def, ctx);
    expect(called).toBe(false);
    expect(r.source).toBe("template");
  });

  it("Workers AI 输出去掉思考块和代码围栏", async () => {
    const r = await generateHandoff(
      { LLM_MODE: "workers-ai", AI: fakeAi(() => ({ response: "<think>草稿</think>```markdown\n# 调研\n内容\n```" })) },
      def,
      ctx,
    );
    expect(r).toEqual({ content: "# 调研\n内容", source: "workers-ai", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" });
  });

  it("兼容 OpenAI 风格返回并使用配置的模型", async () => {
    let usedModel = "";
    const r = await generateHandoff(
      {
        LLM_MODE: "workers-ai",
        AI_MODEL: "@cf/test/model",
        AI: fakeAi((m) => ((usedModel = m), { choices: [{ message: { content: "# 好" } }] })),
      },
      def,
      ctx,
    );
    expect(usedModel).toBe("@cf/test/model");
    expect(r.content).toBe("# 好");
  });

  it("模型失败时回退为模板占位稿，不中断流程", async () => {
    const r = await generateHandoff(
      {
        LLM_MODE: "workers-ai",
        AI: fakeAi(() => {
          throw new Error("quota exceeded");
        }),
      },
      def,
      ctx,
    );
    expect(r.source).toBe("template");
    expect(r.warning).toContain("quota");
    expect(r.content).toContain("Workers AI 调用失败");
  });

  const failingAi = fakeAi(() => {
    throw new Error("4006: daily free allocation exhausted");
  });

  it("Workers AI 额度用完时改用 DeepSeek，并记下实际模型", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ choices: [{ message: { content: "```markdown\n# DeepSeek 稿\n```" } }] }));
    }) as unknown as typeof fetch;
    const r = await generateHandoff({ LLM_MODE: "workers-ai", AI: failingAi, DEEPSEEK_KEY: "ds-secret" }, def, ctx, fetcher);
    expect(r).toMatchObject({ content: "# DeepSeek 稿", source: "deepseek", model: "deepseek-chat" });
    expect(r.warning).toContain("exhausted");
    // 调研类交接物会先调搜索端点（这里返回的 JSON 没有 results，等于无结果），再调 chat
    const chat = calls.find((c) => c.url === "https://api.deepseek.com/chat/completions")!;
    expect(chat).toBeTruthy();
    expect((chat.init.headers as Record<string, string>).Authorization).toBe("Bearer ds-secret");
    const body = JSON.parse(chat.init.body as string);
    expect(body.model).toBe("deepseek-chat");
    expect(body.messages[0].content).toContain("竞品调研");
  });

  it("Workers AI 正常时不调用 DeepSeek chat（调研搜索端点除外）", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => ((urls.push(String(url)), new Response("{}")))) as unknown as typeof fetch;
    const r = await generateHandoff({ LLM_MODE: "workers-ai", AI: fakeAi(() => ({ response: "# 好" })), DEEPSEEK_KEY: "k" }, def, ctx, fetcher);
    expect(r.source).toBe("workers-ai");
    expect(urls.some((u) => u.endsWith("/chat/completions"))).toBe(false);
  });

  it("两个模型都失败时回退为模板，并写明两边原因", async () => {
    const fetcher = (async () => new Response("insufficient balance", { status: 402 })) as unknown as typeof fetch;
    const r = await generateHandoff({ LLM_MODE: "workers-ai", AI: failingAi, DEEPSEEK_KEY: "ds-secret", DEEPSEEK_MODEL: "deepseek-x" }, def, ctx, fetcher);
    expect(r).toMatchObject({ source: "template", model: null });
    expect(r.warning).toContain("Workers AI 调用失败");
    expect(r.warning).toContain("DeepSeek 调用失败（DeepSeek HTTP 402");
    expect(r.warning).not.toContain("ds-secret");
  });
});

describe("Notion 同步（可选）", () => {
  it("没有令牌或总页 ID 时不启用", () => {
    expect(notionEnabled({})).toBe(false);
    expect(notionEnabled({ NOTION_PARENT_PAGE_ID: "x" })).toBe(false);
    expect(notionEnabled({ NOTION_TOKEN: "t", NOTION_PARENT_PAGE_ID: "x" })).toBe(true);
  });

  it("Markdown 转 Notion 块", () => {
    const blocks = markdownToBlocks(
      "# 标题\n\n## 小节\n- 项目\n1. 第一\n- [x] 已完成\n- [ ] 未完成\n> 提示\n| 名称 | 定价 |\n| --- | --- |\n| A | 免费 |\n正文\n---",
    );
    expect(blocks.map((b) => b.type)).toEqual([
      "heading_1",
      "heading_2",
      "bulleted_list_item",
      "numbered_list_item",
      "to_do",
      "to_do",
      "quote",
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
    expect((blocks[4].to_do as { checked: boolean }).checked).toBe(true);
  });

  it("长文本拆成不超过 Notion 限制的片段", () => {
    const [b] = markdownToBlocks("字".repeat(4500));
    const rich = (b.paragraph as { rich_text: { text: { content: string } }[] }).rich_text;
    expect(rich.length).toBe(3);
    expect(rich.every((r) => r.text.content.length <= 2000)).toBe(true);
  });

  it("超过 100 块时分批追加；替换时先归档旧页", async () => {
    const calls: { method: string; url: string; body: Record<string, unknown> }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url, body: init.body ? JSON.parse(init.body as string) : {} });
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
      return new Response(JSON.stringify({ id: "new-page" }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new NotionClient("secret", fetcher);
    const md = Array.from({ length: 230 }, (_, i) => `- 第 ${i} 行`).join("\n");
    const id = await client.replacePage("parent", "old-page", "竞品调研", md);
    expect(id).toBe("new-page");
    expect(calls[0]).toMatchObject({ method: "PATCH", url: expect.stringContaining("/pages/old-page") });
    expect(calls[1].method).toBe("POST");
    expect((calls[1].body.children as unknown[]).length).toBe(100);
    expect(calls.slice(2).map((c) => (c.body.children as unknown[]).length)).toEqual([100, 30]);
  });

  it("默认使用全局 fetch 时不会出现 Illegal invocation", async () => {
    // outbound mock 会应答 api.notion.com；能正常拿到页面 id 即证明全局 fetch 可用。
    await expect(new NotionClient("t").createPage("p", "t", "x")).resolves.toBeTypeOf("string");
  });

  it("Notion 报错时抛出带状态码的错误", async () => {
    const client = new NotionClient("t", (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch);
    await expect(client.createPage("p", "t", "x")).rejects.toThrow("401");
  });
});
