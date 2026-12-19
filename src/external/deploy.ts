import { GitHubClient, ServiceError, parseProductRepo } from "../engineering";
import { CloudflareClient } from "./cloudflare";
import { COMPANY_WORKER_NAME, deployMissing, type ExternalEnv } from "./config";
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

/** D2 批准且测试通过后：核对 main 的 CI，触发产品仓库部署工作流。 */
export async function startPublicDeploy(input: {
  env: ExternalEnv;
  slug: string;
  repoUrl: string | null;
  testVerdict: string;
}): Promise<DeployStart> {
  const missing = deployMissing(input.env);
  if (missing.length) throw new ServiceError(missingMessage("公开部署", missing), 409);
  if (input.testVerdict !== "通过") throw new ServiceError("测试未通过，不能公开部署", 409);
  if (!input.repoUrl) throw new ServiceError("本项目还没有独立 GitHub 仓库，不能公开部署", 409);

  const name = workerName(input.slug);
  const repo = parseProductRepo(input.repoUrl, input.env);
  const gh = new GitHubClient(input.env.GITHUB_TOKEN!);
  const info = await gh.getRepo(repo.owner, repo.name);
  const sha = await gh.getCommitSha(repo.owner, repo.name, info.defaultBranch);
  const ci = await gh.ci(repo.owner, repo.name, sha);
  if (ci.state === "pending") throw new ServiceError("部署前测试尚未完成：main 的 CI 还在运行", 409);
  if (ci.state === "failed") {
    throw new ServiceError(`部署前测试未通过：${ci.failures.join("；")}`, 409);
  }

  await ensureWorkflow(gh, repo.owner, repo.name);
  await gh.putSecret(repo.owner, repo.name, "CLOUDFLARE_API_TOKEN", input.env.CLOUDFLARE_API_TOKEN!);
  await gh.putSecret(repo.owner, repo.name, "CLOUDFLARE_ACCOUNT_ID", input.env.CLOUDFLARE_ACCOUNT_ID!);
  await gh.dispatchWorkflow(repo.owner, repo.name, "public-deploy.yml", info.defaultBranch);
  return {
    status: "running",
    message: `已触发 ${repo.url} 的公开部署工作流（会先跑测试）。Worker 名：${name}`,
    url: null,
    workflowUrl: `${repo.url}/actions`,
  };
}

export async function pollPublicDeploy(input: {
  env: ExternalEnv;
  slug: string;
  repoUrl: string | null;
}): Promise<DeployPoll> {
  const missing = deployMissing(input.env);
  if (missing.length) throw new ServiceError(missingMessage("公开部署", missing), 409);
  if (!input.repoUrl) throw new ServiceError("本项目还没有独立 GitHub 仓库，不能公开部署", 409);
  const name = workerName(input.slug);
  const repo = parseProductRepo(input.repoUrl, input.env);
  const gh = new GitHubClient(input.env.GITHUB_TOKEN!);
  const run = await gh.latestWorkflowRun(repo.owner, repo.name, "public-deploy.yml");
  if (!run || run.status !== "completed") {
    return { status: "running", message: "公开部署工作流仍在运行，等待测试和 wrangler deploy 结束", url: null };
  }
  if (run.conclusion !== "success") {
    return {
      status: "failed",
      message: `公开部署失败：工作流结论为 ${run.conclusion ?? "未知"}。详见 ${run.htmlUrl}`,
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
