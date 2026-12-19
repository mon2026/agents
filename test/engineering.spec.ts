import { describe, expect, it } from "vitest";
import { CursorClient, GitHubClient, ServiceError, buildEngineeringPrompt, ciVerdict, parseProductRepo, parsePullUrl, repoNameCandidates } from "../src/engineering";
import { GateError, assertCanStartEngineering } from "../src/domain/gates";
import type { Decision, Handoff } from "../src/domain/types";

const env = { GITHUB_OWNER: "mon2026", COMPANY_REPO: "mon2026/agents" };

function recorder(handler: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("重名仓库候选", () => {
  it("slug 被占用时依次尝试 -app 和数字后缀", () => {
    expect(repoNameCandidates("alert").slice(0, 4)).toEqual(["alert", "alert-app", "alert-2", "alert-3"]);
  });
});

describe("产品仓库地址", () => {
  it("只接受公司账号下的独立仓库", () => {
    expect(parseProductRepo("https://github.com/mon2026/confucius-agent.git", env).url).toBe(
      "https://github.com/mon2026/confucius-agent",
    );
    expect(() => parseProductRepo("https://github.com/mon2026/agents", env)).toThrow("公司系统仓库");
    expect(() => parseProductRepo("https://github.com/MON2026/Agents/", env)).toThrow("公司系统仓库");
    expect(() => parseProductRepo("https://github.com/other/x", env)).toThrow("mon2026");
    expect(() => parseProductRepo("http://github.com/mon2026/x", env)).toThrow(ServiceError);
    expect(() => parseProductRepo("https://gitlab.com/mon2026/x", env)).toThrow(ServiceError);
  });
});

describe("研发门禁", () => {
  const d1: Decision = { id: "D1", outcome: "做", note: "做", decidedAt: "", recordedBy: "ceo-console" };
  const ready = new Set(["requirements-acceptance", "engineering-delivery"]);

  it("没有 D1「做」不能建仓写代码", () => {
    expect(() => assertCanStartEngineering({ stage: "build" }, [], ready)).toThrow(GateError);
    expect(() => assertCanStartEngineering({ stage: "build" }, [{ ...d1, outcome: "只验证先不开发" }], ready)).toThrow("D1");
  });

  it("需求和研发计划没齐、或项目已停止时不能开工", () => {
    expect(() => assertCanStartEngineering({ stage: "build" }, [d1], new Set(["requirements-acceptance"]))).toThrow("研发计划");
    expect(() => assertCanStartEngineering({ stage: "stopped" }, [d1], ready)).toThrow("停止");
    expect(() => assertCanStartEngineering({ stage: "ceo-external" }, [d1], ready)).not.toThrow();
  });
});

describe("GitHub 建仓", () => {
  it("组织账号走 /orgs 接口，建私有仓库并带 README", async () => {
    const { calls, fetcher } = recorder((url, init) => {
      if (url.endsWith("/repos/acme/demo")) return json({}, 404);
      if (url.endsWith("/users/acme")) return json({ type: "Organization" });
      if (init.method === "POST") return json({ html_url: "https://github.com/acme/demo", name: "demo", owner: { login: "acme" } }, 201);
      return json({}, 500);
    });
    const repo = await new GitHubClient("gh-secret", fetcher).createRepo("acme", "demo", "说明");
    expect(repo.url).toBe("https://github.com/acme/demo");
    const post = calls.find((c) => c.init.method === "POST")!;
    expect(post.url).toBe("https://api.github.com/orgs/acme/repos");
    expect(JSON.parse(post.init.body as string)).toMatchObject({ name: "demo", private: true, auto_init: true });
  });

  it("令牌属于别的账号时拒绝，报错里没有令牌", async () => {
    const { fetcher } = recorder((url) => {
      if (url.includes("/repos/")) return json({}, 404);
      if (url.endsWith("/users/mon2026")) return json({ type: "User" });
      if (url.endsWith("/user")) return json({ login: "someone-else" });
      return json({}, 500);
    });
    const err = await new GitHubClient("gh-secret", fetcher).createRepo("mon2026", "x", "").catch((e: Error) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as Error).message).toContain("someone-else");
    expect((err as Error).message).not.toContain("gh-secret");
  });

  it("建仓权限不足时报出 GitHub 的说明", async () => {
    const { fetcher } = recorder((url, init) => {
      if (url.includes("/repos/mon2026/x")) return json({}, 404);
      if (url.endsWith("/users/mon2026")) return json({ type: "User" });
      if (url.endsWith("/user")) return json({ login: "mon2026" });
      if (init.method === "POST") return json({ message: "Resource not accessible by personal access token" }, 403);
      return json({}, 500);
    });
    await expect(new GitHubClient("t", fetcher).createRepo("mon2026", "x", "")).rejects.toThrow("Resource not accessible");
  });
});

describe("Cursor Cloud Agents API", () => {
  it("用 Bearer 鉴权创建 agent，在 main 上开工并自动开 PR", async () => {
    const { calls, fetcher } = recorder(() =>
      json({ agent: { id: "bc-1", status: "ACTIVE" }, run: { id: "run-1", status: "CREATING" } }),
    );
    const r = await new CursorClient("cursor-secret", fetcher).createAgent({
      name: "x",
      prompt: "写代码",
      repoUrl: "https://github.com/mon2026/demo",
      model: "composer-2",
    });
    expect(r.agent.id).toBe("bc-1");
    expect(calls[0].url).toBe("https://api.cursor.com/v1/agents");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer cursor-secret");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      name: "x",
      prompt: { text: "写代码" },
      model: { id: "composer-2" },
      repos: [{ url: "https://github.com/mon2026/demo", startingRef: "main" }],
      autoCreatePR: true,
    });
  });

  it.each([
    [401, "CURSOR_API_KEY 无效"],
    [403, "套餐或权限"],
    [404, "GitHub 集成"],
  ])("HTTP %i 给出可操作的中文说明，不含 key", async (status, hint) => {
    const { fetcher } = recorder(() => json({ error: { code: "x_code", message: "detail" } }, status));
    const err = (await new CursorClient("cursor-secret", fetcher).getAgent("bc-1").catch((e: Error) => e)) as Error;
    expect(err.message).toContain(hint);
    expect(err.message).toContain("x_code");
    expect(err.message).not.toContain("cursor-secret");
  });
});

describe("CI 结论与 PR 地址", () => {
  const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });

  it("没有检查或还有检查没跑完时等待；全部成功才算通过", () => {
    expect(ciVerdict([])).toEqual({ state: "pending" });
    expect(ciVerdict([run("test", "completed", "success"), run("lint", "in_progress", null)])).toEqual({ state: "pending" });
    expect(ciVerdict([run("test", "completed", "success"), run("docs", "completed", "skipped")])).toEqual({ state: "passed" });
    expect(ciVerdict([run("test", "completed", "failure"), run("lint", "completed", "cancelled")])).toEqual({
      state: "failed",
      failures: ["test：failure", "lint：cancelled"],
    });
  });

  it("只认 GitHub PR 地址", () => {
    expect(parsePullUrl("https://github.com/mon2026/confucius-agent/pull/12")).toEqual({ owner: "mon2026", name: "confucius-agent", number: 12 });
    expect(parsePullUrl("https://github.com/mon2026/x/issues/1")).toBeNull();
    expect(parsePullUrl("https://evil.test/mon2026/x/pull/1")).toBeNull();
  });
});

describe("研发任务书", () => {
  it("包含本项目需求、内部口令、禁止部署和禁止写密钥", () => {
    const h = (key: string, content: string): Handoff => ({
      key, role: "product", title: key, path: key, content, source: "workers-ai", model: "m", updatedAt: "",
    });
    const prompt = buildEngineeringPrompt(
      { slug: "agent", name: "孔夫子", idea: "跟人交流，给人生建议" },
      [h("idea-card", "想法卡内容"), h("requirements-acceptance", "A1 能对话"), h("engineering-delivery", "Worker 方案")],
    );
    for (const s of ["slug：agent", "跟人交流，给人生建议", "A1 能对话", "Worker 方案", "ACCESS_TOKEN", "PUBLIC_ACCESS", "不要执行 wrangler deploy", "不要把任何密钥"]) {
      expect(prompt).toContain(s);
    }
  });
});
