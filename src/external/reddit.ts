import { ServiceError } from "../engineering";
import { redditMissing, type ExternalEnv } from "./config";
import { missingMessage } from "./limits";

/** Reddit 发帖：OAuth2 script app（密码模式）。凭据只从 Worker secret 读取，不写进提示词。 */

export const REDDIT_TOKEN_URL = "https://www.reddit.com/api/v1/access_token";
export const REDDIT_SUBMIT_URL = "https://oauth.reddit.com/api/submit";
export const REDDIT_TITLE_MAX = 300;

export interface RedditPostResult {
  executed: true;
  message: string;
  postId: string;
  url: string;
}

export function clipRedditTitle(title: string): string {
  const trimmed = title.replace(/\s+/g, " ").trim();
  if (trimmed.length <= REDDIT_TITLE_MAX) return trimmed;
  return `${trimmed.slice(0, REDDIT_TITLE_MAX - 1)}…`;
}

function configError(env: ExternalEnv): ServiceError {
  return new ServiceError(
    `${missingMessage("Reddit 发帖", redditMissing(env))}请在 reddit.com/prefs/apps 创建 script 应用，把 client id、secret、账号和密码配到 Cloudflare dashboard 里 Worker virtual-software-company 的 Settings → Variables and Secrets（secret REDDIT_CLIENT_ID、REDDIT_CLIENT_SECRET、REDDIT_USERNAME、REDDIT_PASSWORD）。`,
    409,
  );
}

interface RedditTokenResponse {
  access_token?: string;
  error?: string;
  message?: string;
}

async function fetchAccessToken(env: ExternalEnv, fetcher: typeof fetch): Promise<string> {
  const basic = btoa(`${env.REDDIT_CLIENT_ID}:${env.REDDIT_CLIENT_SECRET}`);
  const res = await fetcher(REDDIT_TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": `virtual-software-company/1.0 (by /u/${env.REDDIT_USERNAME})`,
    },
    body: new URLSearchParams({
      grant_type: "password",
      username: env.REDDIT_USERNAME ?? "",
      password: env.REDDIT_PASSWORD ?? "",
    }).toString(),
  });
  const raw = await res.text();
  let body: RedditTokenResponse = {};
  try {
    body = raw ? (JSON.parse(raw) as RedditTokenResponse) : {};
  } catch {
    body = { message: raw.slice(0, 200) };
  }
  if (!res.ok || !body.access_token) {
    const detail = body.error || body.message || raw.slice(0, 200);
    throw new ServiceError(`Reddit 发帖失败：获取访问令牌失败（${res.status}）：${detail}`, 502);
  }
  return body.access_token;
}

/** CEO 批准 D7 后，用 Reddit API 真实发文本帖（kind=self）。 */
export async function executeRedditPost(input: {
  env: ExternalEnv;
  title: string;
  body: string;
  subreddit: string;
  fetcher?: typeof fetch;
}): Promise<RedditPostResult> {
  const missing = redditMissing(input.env);
  if (missing.length) throw configError(input.env);
  const title = clipRedditTitle(input.title);
  if (!title.trim()) throw new ServiceError("Reddit 发帖失败：没有可发布的标题", 409);
  if (!input.body.trim()) throw new ServiceError("Reddit 发帖失败：没有可发布的正文", 409);
  if (!input.subreddit.trim()) throw new ServiceError("Reddit 发帖失败：没有目标版面（subreddit）", 409);

  const fetcher = input.fetcher ?? fetch;
  const token = await fetchAccessToken(input.env, fetcher);
  const params = new URLSearchParams({
    api_type: "json",
    sr: input.subreddit.trim(),
    kind: "self",
    title,
    text: input.body,
  });
  const res = await fetcher(REDDIT_SUBMIT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": `virtual-software-company/1.0 (by /u/${input.env.REDDIT_USERNAME})`,
    },
    body: params.toString(),
  });
  const raw = await res.text();
  let parsed: {
    json?: { data?: { id?: string; url?: string }; errors?: unknown[]; ratelimit?: unknown };
    message?: string;
    error?: string;
  } = {};
  try {
    parsed = raw ? (JSON.parse(raw) as typeof parsed) : {};
  } catch {
    parsed = { message: raw.slice(0, 200) };
  }
  const submitErrors = parsed.json?.errors;
  if (!res.ok || (Array.isArray(submitErrors) && submitErrors.length > 0)) {
    const detail =
      (Array.isArray(submitErrors) && submitErrors.length ? JSON.stringify(submitErrors).slice(0, 200) : "") ||
      parsed.message ||
      parsed.error ||
      raw.slice(0, 200);
    throw new ServiceError(`Reddit 发帖失败：Reddit API 返回 ${res.status}：${detail}`, 502);
  }
  const postId = parsed.json?.data?.id;
  if (!postId) throw new ServiceError("Reddit 发帖失败：Reddit API 没有返回帖子编号", 502);
  const url = parsed.json?.data?.url || `https://www.reddit.com/r/${input.subreddit.trim()}/comments/${postId}`;
  return {
    executed: true,
    message: `已发布 Reddit 帖子 ${postId}`,
    postId,
    url,
  };
}
