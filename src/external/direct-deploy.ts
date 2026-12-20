import { blake3 } from "@noble/hashes/blake3.js";
import { transform } from "sucrase";
import { assetContentType } from "../assets";
import { GitHubClient, ServiceError } from "../engineering";
import { bytesToBase64 } from "./bytes";
import { CloudflareClient } from "./cloudflare";
import { COMPANY_WORKER_NAME } from "./config";

interface WranglerConfig {
  name?: string;
  main?: string;
  compatibility_date?: string;
  compatibility_flags?: string[];
  assets?: { directory?: string; binding?: string; run_worker_first?: string[] | boolean };
  ai?: { binding?: string };
  vars?: Record<string, string>;
}

function parseJsonc(text: string): WranglerConfig {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return JSON.parse(stripped) as WranglerConfig;
}

function assetHash(bytes: Uint8Array, path: string): string {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : "";
  const digest = blake3(new TextEncoder().encode(bytesToBase64(bytes) + ext));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function moduleName(path: string): string {
  return path.replace(/\.ts$/, ".js");
}

function rewriteRelativeImports(code: string): string {
  return code.replace(/(from\s+|import\s*\(\s*|import\s+)(['"])(\.[^'"]+)\2/g, (all, prefix: string, quote: string, spec: string) => {
    if (/\.(js|mjs|cjs|json)$/.test(spec)) return all;
    return `${prefix}${quote}${spec}.js${quote}`;
  });
}

function resolveImport(fromPath: string, spec: string): string {
  const parts = fromPath.split("/").slice(0, -1);
  for (const piece of spec.split("/")) {
    if (piece === "." || piece === "") continue;
    if (piece === "..") parts.pop();
    else parts.push(piece);
  }
  return parts.join("/");
}

function collectRelativeImports(code: string): string[] {
  const specs: string[] = [];
  const re = /(?:from\s+|import\s*\(\s*|import\s+)(['"])(\.[^'"]+)\1/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code))) specs.push(match[2]!);
  return specs;
}

function candidatePaths(resolved: string): string[] {
  if (/\.(ts|js|mjs)$/.test(resolved)) return [resolved, resolved.replace(/\.js$/, ".ts")];
  return [`${resolved}.ts`, `${resolved}.js`, `${resolved}/index.ts`, `${resolved}/index.js`];
}

/**
 * 当 GitHub 拒绝写入 workflow 文件时，由公司系统读取项目记录的仓库，
 * 把 Worker 直接部署到 Cloudflare。不使用 slug 拼仓库名。
 */
export async function deployProductDirectly(input: {
  gh: GitHubClient;
  cf: CloudflareClient;
  owner: string;
  repo: string;
  slug: string;
  branch: string;
}): Promise<{ workerName: string; url: string }> {
  const tree = await input.gh.listTree(input.owner, input.repo, input.branch);
  const paths = new Set(tree.filter((item) => item.type === "blob").map((item) => item.path));
  const wranglerPath = paths.has("wrangler.jsonc") ? "wrangler.jsonc" : paths.has("wrangler.json") ? "wrangler.json" : null;
  if (!wranglerPath) throw new ServiceError(`仓库 ${input.owner}/${input.repo} 没有 wrangler.jsonc，不能直接部署`, 502);
  const wranglerFile = await input.gh.getFile(input.owner, input.repo, wranglerPath);
  if (!wranglerFile) throw new ServiceError(`仓库 ${input.owner}/${input.repo} 读不到 ${wranglerPath}`, 502);
  const wrangler = parseJsonc(wranglerFile.content);
  const worker = (wrangler.name || input.slug).trim();
  if (!worker || worker === COMPANY_WORKER_NAME) {
    throw new ServiceError("不能把产品部署到公司系统 Worker virtual-software-company", 409);
  }

  const entry = (wrangler.main || "src/index.ts").replace(/^\.\//, "");
  if (!paths.has(entry)) throw new ServiceError(`仓库 ${input.owner}/${input.repo} 找不到入口 ${entry}`, 502);

  const needed = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const path = queue.pop()!;
    if (needed.has(path)) continue;
    needed.add(path);
    const file = await input.gh.getFile(input.owner, input.repo, path);
    if (!file) throw new ServiceError(`仓库 ${input.owner}/${input.repo} 缺少模块 ${path}`, 502);
    for (const spec of collectRelativeImports(file.content)) {
      const resolved = resolveImport(path, spec);
      const found = candidatePaths(resolved).find((candidate) => paths.has(candidate));
      if (!found) throw new ServiceError(`仓库 ${input.owner}/${input.repo} 的 ${path} 引用了不存在的 ${spec}`, 502);
      if (!found.startsWith("src/") && !found.endsWith(".ts") && !found.endsWith(".js")) {
        throw new ServiceError(`直接部署暂不支持模块 ${found}`, 502);
      }
      queue.push(found);
    }
    if (/from\s+['"][^./]/.test(file.content) || /import\s+['"][^./]/.test(file.content)) {
      throw new ServiceError(`仓库 ${input.owner}/${input.repo} 的 ${path} 依赖外部包，直接部署目前只支持无运行时依赖的项目`, 502);
    }
  }

  const modules: { name: string; content: string }[] = [];
  for (const path of needed) {
    const file = await input.gh.getFile(input.owner, input.repo, path);
    if (!file) throw new ServiceError(`仓库 ${input.owner}/${input.repo} 缺少模块 ${path}`, 502);
    const js = path.endsWith(".ts")
      ? transform(file.content, { transforms: ["typescript"], filePath: path }).code
      : file.content;
    modules.push({ name: moduleName(path), content: rewriteRelativeImports(js) });
  }

  const assetsDir = (wrangler.assets?.directory || "./public/").replace(/^\.\//, "").replace(/\/$/, "");
  const assetFiles = [...paths].filter((path) => path === assetsDir || path.startsWith(`${assetsDir}/`));
  const manifest: Record<string, { hash: string; size: number }> = {};
  const assetBytes = new Map<string, Uint8Array>();
  const assetTypes = new Map<string, string>();
  for (const path of assetFiles) {
    const file = await input.gh.getFileBytes(input.owner, input.repo, path);
    if (!file) continue;
    const publicPath = `/${path.slice(assetsDir.length).replace(/^\//, "")}`;
    manifest[publicPath] = { hash: assetHash(file.bytes, path), size: file.bytes.byteLength };
    assetBytes.set(manifest[publicPath]!.hash, file.bytes);
    assetTypes.set(manifest[publicPath]!.hash, assetContentType(publicPath) ?? "application/octet-stream");
  }

  let completionJwt: string | undefined;
  if (Object.keys(manifest).length) {
    const session = await input.cf.createAssetUploadSession(worker, manifest);
    completionJwt = session.jwt;
    for (const bucket of session.buckets) {
      const payload: Record<string, { base64: string; contentType: string }> = {};
      for (const hash of bucket) {
        const bytes = assetBytes.get(hash);
        if (!bytes) throw new ServiceError(`资源清单缺少哈希 ${hash}`, 502);
        payload[hash] = {
          base64: bytesToBase64(bytes),
          contentType: assetTypes.get(hash) ?? "application/octet-stream",
        };
      }
      const jwt = await input.cf.uploadAssetBucket(session.jwt, payload);
      if (jwt) completionJwt = jwt;
    }
  }

  const bindings: Record<string, unknown>[] = [];
  if (wrangler.assets?.binding) bindings.push({ type: "assets", name: wrangler.assets.binding });
  if (wrangler.ai?.binding) bindings.push({ type: "ai", name: wrangler.ai.binding });
  const vars = { ...(wrangler.vars ?? {}), PUBLIC_ACCESS: "true" };
  for (const [name, text] of Object.entries(vars)) {
    bindings.push({ type: "plain_text", name, text });
  }

  const metadata: Record<string, unknown> = {
    main_module: moduleName(entry),
    compatibility_date: wrangler.compatibility_date || "2026-12-16",
    compatibility_flags: wrangler.compatibility_flags ?? [],
    bindings,
  };
  if (completionJwt) {
    metadata.assets = {
      jwt: completionJwt,
      config: {
        ...(wrangler.assets?.run_worker_first !== undefined ? { run_worker_first: wrangler.assets.run_worker_first } : {}),
      },
    };
  }

  await input.cf.putScript(worker, metadata, modules);
  await input.cf.enablePublicSubdomain(worker);
  const subdomain = await input.cf.workersSubdomain();
  return { workerName: worker, url: `https://${worker}.${subdomain}.workers.dev` };
}

export function isWorkflowWriteDenied(message: string): boolean {
  return /写入 .+\/\.github\/workflows\/.+\.yml 失败（404）/.test(message) || /写入 \.github\/workflows\/.+\.yml 失败（404）/.test(message);
}
