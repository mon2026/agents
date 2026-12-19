/**
 * 测试用的 GitHub / Cursor / DeepSeek 假服务，运行在 Node 侧（miniflare outboundService）。
 * Worker 里所有对外 fetch 都会到这里；https://mock.test/calls 返回记录下的请求，供测试断言。
 */
type Call = { method: string; url: string; auth: string | null; body: unknown };

const calls: Call[] = [];
const agents = new Map<string, { repoUrl: string; runId: string; pr: number; runs: number }>();
const merged = new Set<string>();
const pushes = new Map<string, number>();
const repoName = (repoUrl: string) => repoUrl.split("/").at(-1)!;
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
    // 仓库名含 ci-red 的 PR，第一次提交 CI 失败，修复后的提交通过。
    const pull = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/pulls\/(\d+)(\/merge)?$/);
    if (pull) {
      const key = `${pull[1]}#${pull[2]}`;
      if (pull[3] && request.method === "PUT") {
        merged.add(key);
        return json({ merged: true, sha: "merge-sha" });
      }
      return json({ state: merged.has(key) ? "closed" : "open", merged: merged.has(key), head: { sha: `sha-${pull[1]}-${pushes.get(pull[1]) ?? 0}` } });
    }
    const checks = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/commits\/([^/]+)\/check-runs$/);
    if (checks) {
      const red = checks[1].includes("ci-red") && checks[2].endsWith("-0");
      return json({ check_runs: [{ name: "test", status: "completed", conclusion: red ? "failure" : "success" }] });
    }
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
      agents.set(id, { repoUrl, runId: `run-${id}`, pr: 1, runs: 1 });
      return json({ agent: { id, status: "ACTIVE", url: `https://cursor.com/agents/${id}`, latestRunId: `run-${id}` }, run: { id: `run-${id}`, status: "CREATING" } });
    }
    const followUp = url.pathname.match(/^\/v1\/agents\/([^/]+)\/runs$/);
    if (followUp && request.method === "POST" && agents.has(followUp[1])) {
      const a = agents.get(followUp[1])!;
      // 测试不通过的修复会开新 PR；CI 修复推到原 PR。
      if ((body as { prompt: { text: string } }).prompt.text.includes("开新的 PR")) a.pr++;
      a.runId = `run-${followUp[1]}-${++a.runs}`;
      pushes.set(repoName(a.repoUrl), (pushes.get(repoName(a.repoUrl)) ?? 0) + 1);
      return json({ run: { id: a.runId, status: "CREATING" } });
    }
    const m = url.pathname.match(/^\/v1\/agents\/([^/]+)(?:\/runs\/([^/]+))?$/);
    if (m && agents.has(m[1])) {
      const a = agents.get(m[1])!;
      if (!m[2]) return json({ id: m[1], status: "IDLE", latestRunId: a.runId });
      const repo = a.repoUrl.replace("https://", "");
      const branches = Array.from({ length: a.pr }, (_, i) => ({
        repoUrl: repo,
        branch: i ? `cursor/fix-${i}` : "cursor/mvp",
        prUrl: `https://${repo}/pull/${i + 1}`,
      }));
      return json({ id: m[2], status: "FINISHED", result: "已完成第一期最小可用产品", git: { branches } });
    }
  }

  if (url.host === "api.deepseek.com") {
    return json({ choices: [{ message: { content: "# DeepSeek 草稿" } }] });
  }

  return json({ error: `未模拟的请求 ${request.method} ${request.url}` }, 599);
}
