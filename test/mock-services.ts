/**
 * 测试用的 GitHub / Cursor / DeepSeek / Cloudflare / 广告 / 发信 / 收款 假服务。
 * Worker 里所有对外 fetch 都会到这里；https://mock.test/calls 返回记录下的请求，供测试断言。
 */
import nacl from "tweetnacl";
import { sealOpen } from "../src/external/seal";

type Call = { method: string; url: string; auth: string | null; body: unknown };

const calls: Call[] = [];
const agents = new Map<string, { repoUrl: string; runId: string; pr: number; runs: number }>();
const merged = new Set<string>();
const pushes = new Map<string, number>();
const repos = new Set<string>(["taken-repo", "legacy-alert"]);
const cancelledRuns = new Map<string, number>();
const files = new Map<string, { sha: string; content: string }>();
const secrets = new Map<string, string>();
const workflowRuns = new Map<string, { id: number; status: string; conclusion: string | null; html_url: string }>();
const workers = new Set<string>();
const deployAttempts = new Map<string, number>();
const keyPair = nacl.box.keyPair();
const repoName = (repoUrl: string) => repoUrl.split("/").at(-1)!;
let seq = 0;
let deploySeq = 0;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function ensureProductFiles(repo: string) {
  const put = (path: string, content: string) => {
    const key = `${repo}:${path}`;
    if (!files.has(key)) files.set(key, { sha: `seed-${repo}-${path}`, content });
  };
  put(
    "wrangler.jsonc",
    JSON.stringify({
      name: repo,
      main: "./src/index.ts",
      compatibility_date: "2026-12-16",
      assets: { directory: "./public/", binding: "ASSETS" },
      ai: { binding: "AI" },
      vars: { PUBLIC_ACCESS: "false" },
    }),
  );
  put("src/index.ts", `export default { async fetch() { return new Response("ok"); } };\n`);
  put("public/index.html", "<!doctype html><title>ok</title><p>公开页</p>");
}

function decodeSecret(encrypted: string): string {
  const opened = sealOpen(Uint8Array.from(atob(encrypted), (c) => c.charCodeAt(0)), keyPair.publicKey, keyPair.secretKey);
  return opened ? new TextDecoder().decode(opened) : "";
}

export async function mockServices(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === "mock.test") {
    if (url.pathname === "/secrets") return json(Object.fromEntries(secrets));
    return json(calls);
  }

  const raw = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }
  calls.push({ method: request.method, url: request.url, auth: request.headers.get("Authorization"), body });

  if (url.host === "api.github.com") {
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
    const commit = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/commits\/([^/]+)$/);
    if (commit && request.method === "GET") return json({ sha: `sha-${commit[1]}-main` });

    const tree = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/git\/trees\/([^/]+)$/);
    if (tree && request.method === "GET") {
      ensureProductFiles(tree[1]);
      const prefix = `${tree[1]}:`;
      const blobs = [...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ path: key.slice(prefix.length), type: "blob" }));
      return json({ tree: blobs, truncated: false });
    }

    const contents = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/contents\/(.+)$/);
    if (contents) {
      const repo = contents[1];
      const path = decodeURIComponent(contents[2]);
      const key = `${repo}:${path}`;
      if (request.method === "GET") {
        ensureProductFiles(repo);
        const file = files.get(key);
        if (!file) return json({ message: "Not Found" }, 404);
        return json({ sha: file.sha, encoding: "base64", content: Buffer.from(file.content, "utf8").toString("base64") });
      }
      if (request.method === "PUT") {
        if (repo.includes("workflow-denied") && path.startsWith(".github/workflows/")) {
          return json({ message: "Not Found" }, 404);
        }
        const content = Buffer.from((body as { content: string }).content, "base64").toString("utf8");
        files.set(key, { sha: `file-${++seq}`, content });
        return json({ content: { path } }, 201);
      }
    }

    if (url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/actions\/secrets\/public-key$/) && request.method === "GET") {
      let key = "";
      const bytes = keyPair.publicKey;
      for (const b of bytes) key += String.fromCharCode(b);
      return json({ key_id: "mock-key", key: btoa(key) });
    }
    const secretPut = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/actions\/secrets\/([^/]+)$/);
    if (secretPut && request.method === "PUT") {
      secrets.set(`${secretPut[1]}:${secretPut[2]}`, decodeSecret((body as { encrypted_value: string }).encrypted_value));
      return new Response(null, { status: 204 });
    }
    const dispatch = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/actions\/workflows\/public-deploy\.yml\/dispatches$/);
    if (dispatch && request.method === "POST") {
      const name = dispatch[1];
      const attempt = (deployAttempts.get(name) ?? 0) + 1;
      deployAttempts.set(name, attempt);
      const failed = name.includes("deploy-fail") || (name.includes("deploy-retry") && attempt === 1);
      workflowRuns.set(name, {
        id: ++deploySeq,
        status: "completed",
        conclusion: failed ? "failure" : "success",
        html_url: `https://github.com/mon2026/${name}/actions/runs/${deploySeq}`,
      });
      if (!failed) workers.add(name);
      return new Response(null, { status: 204 });
    }
    const runs = url.pathname.match(/^\/repos\/mon2026\/([^/]+)\/actions\/workflows\/public-deploy\.yml\/runs$/);
    if (runs && request.method === "GET") {
      const run = workflowRuns.get(runs[1]);
      return json({ workflow_runs: run ? [run] : [] });
    }

    const repoGet = url.pathname.match(/^\/repos\/mon2026\/([^/]+)$/);
    if (repoGet && request.method === "GET") {
      if (repos.has(repoGet[1])) return json({ id: 1, default_branch: "main", permissions: { push: true } });
      return json({ message: "Not Found" }, 404);
    }
    if (request.method === "GET" && url.pathname.startsWith("/repos/")) return json({ message: "Not Found" }, 404);
    if (url.pathname === "/users/mon2026") return json({ login: "mon2026", type: "User" });
    if (url.pathname === "/user") return json({ login: "mon2026" });
    if (request.method === "POST" && url.pathname === "/user/repos") {
      const { name } = body as { name: string };
      repos.add(name);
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
      const name = repoName(a.repoUrl);
      const seen = cancelledRuns.get(name) ?? 0;
      if (name.includes("cursor-cancel-always") || (name.includes("cursor-cancel") && seen < 1)) {
        cancelledRuns.set(name, seen + 1);
        return json({ id: m[2], status: "CANCELLED", result: null });
      }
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

  // Notion：建页返回固定 id，供交接物推送 TG 时拼完整文档链接。
  if (url.host === "api.notion.com") {
    if (request.method === "POST" && url.pathname === "/v1/pages") {
      return json({ object: "page", id: `11111111-2222-3333-4444-${String(++seq).padStart(12, "0")}` });
    }
    return json({ object: "page", id: "ok" });
  }

  if (url.host === "api.telegram.org") {
    const method = url.pathname.split("/").pop();
    if (method === "sendMessage") return json({ ok: true, result: { message_id: ++seq } });
    if (method === "answerCallbackQuery") return json({ ok: true, result: true });
    if (method === "setWebhook" || method === "getWebhookInfo") {
      return json({ ok: true, result: { url: "https://virtual-software-company.moncici.workers.dev/api/telegram/webhook", pending_update_count: 0 } });
    }
    return json({ ok: true, result: {} });
  }

  if (url.host === "www.reddit.com" && url.pathname === "/api/v1/access_token") {
    return json({ access_token: "reddit-access-token" });
  }
  if (url.host === "oauth.reddit.com" && url.pathname === "/api/submit") {
    const params = new URLSearchParams(String(body));
    if (params.get("sr") === "ban-subreddit") {
      return json({ json: { errors: [["BAD_SR", "That subreddit doesn't exist"]] } }, 400);
    }
    return json({ json: { data: { id: "t3_reddit1", url: `https://www.reddit.com/r/${params.get("sr")}/comments/t3_reddit1` } } });
  }

  if (url.host === "api.cloudflare.com") {
    if (url.pathname.endsWith("/workers/subdomain")) return json({ success: true, result: { subdomain: "moncici" } });
    if (url.pathname.endsWith("/assets-upload-session") && request.method === "POST") {
      const manifest = (body as { manifest?: Record<string, { hash: string }> } | null)?.manifest ?? {};
      const hashes = Object.values(manifest).map((entry) => entry.hash);
      return json({ success: true, result: { jwt: "upload-jwt", buckets: hashes.length ? [hashes] : [] } });
    }
    if (url.pathname.includes("/workers/assets/upload") && request.method === "POST") {
      return json({ success: true, result: { jwt: "complete-jwt" } }, 201);
    }
    const script = url.pathname.match(/\/workers\/scripts\/([^/]+)(\/subdomain)?$/);
    if (script) {
      const name = script[1];
      if (script[2] && request.method === "POST") return json({ success: true, result: { enabled: true, previews_enabled: false } });
      if (request.method === "PUT") {
        if (name.includes("deploy-fail")) return json({ success: false, errors: [{ message: "deploy failed" }] }, 500);
        workers.add(name);
        return json({ success: true, result: { id: name } });
      }
      if (request.method === "GET") return workers.has(name) ? json({ success: true, result: { id: name } }) : json({ success: false, errors: [{ message: "not found" }] }, 404);
    }
  }

  if (url.host === "api.x.com" && request.method === "POST" && url.pathname === "/2/tweets") {
    const text = String((body as { text?: string }).text ?? "");
    if (text.includes("tweet-fail")) return json({ title: "Unauthorized", detail: "mock tweet failed" }, 500);
    return json({ data: { id: "tweet-1", text } });
  }

  if (url.host === "ads.mock.test") {
    const payload = body as { budget?: number };
    if ((payload.budget ?? 0) > 500) return json({ error: "over budget" }, 400);
    return json({ campaignId: "camp-1", spent: Math.min(payload.budget ?? 0, 500) });
  }

  if (url.host === "api.resend.com") return json({ id: "email-1" });
  if (url.host === "api.stripe.com") return json({ url: "https://pay.mock.test/checkout/1" });

  return json({ error: `未模拟的请求 ${request.method} ${request.url}` }, 599);
}
