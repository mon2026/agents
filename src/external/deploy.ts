import { GitHubClient, ServiceError, parseProductRepo } from "../engineering";
import { CloudflareClient } from "./cloudflare";
import { COMPANY_WORKER_NAME, deployMissing, type ExternalEnv } from "./config";
import { deployProductDirectly, isWorkflowWriteDenied } from "./direct-deploy";
import { missingMessage } from "./limits";
import { PUBLIC_DEPLOY_WORKFLOW, PUBLIC_DEPLOY_WORKFLOW_PATH } from "./workflow";

export interface DeployStart {
  status: "running" | "succeeded";
  message: string;
  url: string | null;
  workflowUrl: string | null;
}

export interface DeployPoll {
  status: "running" | "succeeded" | "failed";
  message: string;
  url: string | null;
}

function workerName(slug: string): string {
  if (slug === COMPANY_WORKER_NAME) {
    throw new ServiceError("不能把产品部署到公司系统 Worker virtual-software-company", 409);
  }
  return slug;
}

async function productWorkerName(gh: GitHubClient, owner: string, repo: string, slug: string): Promise<string> {
  const file = (await gh.getFile(owner, repo, "wrangler.jsonc")) ?? (await gh.getFile(owner, repo, "wrangler.json"));
  if (file) {
    try {
      const stripped = file.content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const name = (JSON.parse(stripped) as { name?: string }).name?.trim();
      if (name) return workerName(name);
    } catch {
      // 配置读失败时退回 slug，避免把产品部署到公司 Worker。
    }
  }
  return workerName(slug);
}

async function ensureWorkflow(gh: GitHubClient, owner: string, name: string): Promise<void> {
  const existing = await gh.getFile(owner, name, PUBLIC_DEPLOY_WORKFLOW_PATH);
  if (existing?.content.trim() === PUBLIC_DEPLOY_WORKFLOW.trim()) return;
  await gh.putFile(
    owner,
    name,
    PUBLIC_DEPLOY_WORKFLOW_PATH,
    PUBLIC_DEPLOY_WORKFLOW,
    "加入公开部署工作流：测试通过后部署本项目 Worker",
    existing?.sha,
  );
}

async function deployDirect(input: {
  env: ExternalEnv;
  gh: GitHubClient;
  owner: string;
  repo: string;
  slug: string;
  branch: string;
  repoUrl: string;
  reason: string;
}): Promise<DeployStart> {
  const cf = new CloudflareClient(input.env.CLOUDFLARE_API_TOKEN!, input.env.CLOUDFLARE_ACCOUNT_ID!);
  const deployed = await deployProductDirectly({
    gh: input.gh,
    cf,
    owner: input.owner,
    repo: input.repo,
    slug: input.slug,
    branch: input.branch,
  });
  return {
    status: "succeeded",
    message: `公开部署成功：${deployed.url}。部署工作流未能写入，已改为从项目仓库 ${input.repoUrl} 直接部署到 Worker ${deployed.workerName}。`,
    url: deployed.url,
    workflowUrl: null,
  };
}

/** D2 批准且测试通过后：只用项目记录的仓库地址，核对 main 的 CI，再部署。 */
export async function startPublicDeploy(input: {
  env: ExternalEnv;
  slug: string;
  repoUrl: string | null;
  testVerdict: string;
  preferDirect?: boolean;
}): Promise<DeployStart> {
  const missing = deployMissing(input.env);
  if (missing.length) throw new ServiceError(missingMessage("公开部署", missing), 409);
  if (input.testVerdict !== "通过") throw new ServiceError("测试未通过，不能公开部署", 409);
  if (!input.repoUrl) throw new ServiceError("本项目还没有独立 GitHub 仓库，不能公开部署", 409);

  const repo = parseProductRepo(input.repoUrl, input.env);
  const gh = new GitHubClient(input.env.GITHUB_TOKEN!);
  const info = await gh.getRepo(repo.owner, repo.name);
  const sha = await gh.getCommitSha(repo.owner, repo.name, info.defaultBranch);
  const ci = await gh.ci(repo.owner, repo.name, sha);
  if (ci.state === "pending") throw new ServiceError("部署前测试尚未完成：main 的 CI 还在运行", 409);
  if (ci.state === "failed") {
    throw new ServiceError(`部署前测试未通过：${ci.failures.join("；")}`, 409);
  }

  if (input.preferDirect) {
    return deployDirect({
      env: input.env,
      gh,
      owner: repo.owner,
      repo: repo.name,
      slug: input.slug,
      branch: info.defaultBranch,
      repoUrl: repo.url,
      reason: "上次写入部署工作流失败，",
    });
  }

  try {
    await ensureWorkflow(gh, repo.owner, repo.name);
    await gh.putSecret(repo.owner, repo.name, "CLOUDFLARE_API_TOKEN", input.env.CLOUDFLARE_API_TOKEN!);
    await gh.putSecret(repo.owner, repo.name, "CLOUDFLARE_ACCOUNT_ID", input.env.CLOUDFLARE_ACCOUNT_ID!);
    await gh.dispatchWorkflow(repo.owner, repo.name, "public-deploy.yml", info.defaultBranch);
    const name = await productWorkerName(gh, repo.owner, repo.name, input.slug);
    return {
      status: "running",
      message: `已触发 ${repo.url} 的公开部署工作流（会先跑测试）。Worker 名：${name}`,
      url: null,
      workflowUrl: `${repo.url}/actions`,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!isWorkflowWriteDenied(message) && !message.includes("触发部署工作流失败（404）")) throw err;
    return deployDirect({
      env: input.env,
      gh,
      owner: repo.owner,
      repo: repo.name,
      slug: input.slug,
      branch: info.defaultBranch,
      repoUrl: repo.url,
      reason: `GitHub 拒绝写入 ${repo.url} 的部署工作流（${message}）。`,
    });
  }
}

export async function pollPublicDeploy(input: {
  env: ExternalEnv;
  slug: string;
  repoUrl: string | null;
}): Promise<DeployPoll> {
  const missing = deployMissing(input.env);
  if (missing.length) throw new ServiceError(missingMessage("公开部署", missing), 409);
  if (!input.repoUrl) throw new ServiceError("本项目还没有独立 GitHub 仓库，不能公开部署", 409);
  const repo = parseProductRepo(input.repoUrl, input.env);
  const gh = new GitHubClient(input.env.GITHUB_TOKEN!);
  const name = await productWorkerName(gh, repo.owner, repo.name, input.slug);
  const run = await gh.latestWorkflowRun(repo.owner, repo.name, "public-deploy.yml");
  if (!run || run.status !== "completed") {
    return { status: "running", message: "公开部署工作流仍在运行，等待测试和 wrangler deploy 结束", url: null };
  }
  if (run.conclusion !== "success") {
    return {
      status: "failed",
      message: `公开部署失败：${repo.url} 工作流结论为 ${run.conclusion ?? "未知"}。详见 ${run.htmlUrl}`,
      url: null,
    };
  }
  const cf = new CloudflareClient(input.env.CLOUDFLARE_API_TOKEN!, input.env.CLOUDFLARE_ACCOUNT_ID!);
  if (!(await cf.scriptExists(name))) {
    return { status: "failed", message: `公开部署失败：工作流已结束，但 Cloudflare 上没有 Worker ${name}`, url: null };
  }
  await cf.enablePublicSubdomain(name);
  const subdomain = await cf.workersSubdomain();
  const url = `https://${name}.${subdomain}.workers.dev`;
  return { status: "succeeded", message: `已公开部署到本项目 Worker：${url}`, url };
}
