/**
 * 测试用的 GitHub / Cursor / DeepSeek 假服务，运行在 Node 侧（miniflare outboundService）。
 * Worker 里所有对外 fetch 都会到这里；https://mock.test/calls 返回记录下的请求，供测试断言。
 */
type Call = { method: string; url: string; auth: string | null; body: unknown };

const calls: Call[] = [];
const agents = new Map<string, string>();
let seq = 0;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export async function mockServices(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === "mock.test") return json(calls);

  const text = request.method === "GET" ? "" : await request.text();
  const body = text ? JSON.parse(text) : null;
  calls.push({ method: request.method, url: request.url, auth: request.headers.get("Authorization"), body });

  if (url.host === "api.github.com") {
    if (request.method === "GET" && url.pathname === "/repos/mon2026/taken-repo") return json({ id: 1 });
    if (request.method === "GET" && url.pathname.startsWith("/repos/")) return json({ message: "Not Found" }, 404);
    if (url.pathname === "/users/mon2026") return json({ login: "mon2026", type: "User" });
    if (url.pathname === "/user") return json({ login: "mon2026" });
    if (request.method === "POST" && url.pathname === "/user/repos") {
      const { name } = body as { name: string };
      return json({ html_url: `https://github.com/mon2026/${name}`, name, owner: { login: "mon2026" } }, 201);
    }
  }

  if (url.host === "api.cursor.com") {
    if (request.method === "POST" && url.pathname === "/v1/agents") {
      const repoUrl = (body as { repos: { url: string }[] }).repos[0].url;
      if (repoUrl.endsWith("/no-cursor-access")) return json({ error: { code: "repository_not_found", message: "no access" } }, 404);
      const id = `bc-test-${++seq}`;
      agents.set(id, repoUrl);
      return json({ agent: { id, status: "ACTIVE", url: `https://cursor.com/agents/${id}`, latestRunId: `run-${id}` }, run: { id: `run-${id}`, status: "CREATING" } });
    }
    const m = url.pathname.match(/^\/v1\/agents\/([^/]+)(?:\/runs\/([^/]+))?$/);
    if (m && agents.has(m[1])) {
      if (!m[2]) return json({ id: m[1], status: "IDLE", latestRunId: `run-${m[1]}` });
      const repo = agents.get(m[1])!.replace("https://", "");
      return json({
        id: m[2],
        status: "FINISHED",
        result: "已完成第一期最小可用产品",
        git: { branches: [{ repoUrl: repo, branch: "cursor/mvp", prUrl: `https://${repo}/pull/1` }] },
      });
    }
  }

  if (url.host === "api.deepseek.com") {
    return json({ choices: [{ message: { content: "# DeepSeek 草稿" } }] });
  }

  return json({ error: `未模拟的请求 ${request.method} ${request.url}` }, 599);
}
