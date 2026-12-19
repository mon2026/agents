import { ServiceError } from "../engineering";
import { twitterMissing, type ExternalEnv } from "./config";
import { missingMessage } from "./limits";

export const X_TWEETS_URL = "https://api.x.com/2/tweets";
export const TWEET_MAX_CHARS = 280;

export interface TweetResult {
  executed: true;
  message: string;
  tweetId: string;
  url: string;
}

export function clipTweet(text: string): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (trimmed.length <= TWEET_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, TWEET_MAX_CHARS - 1)}…`;
}

/** CEO 批准 D6 后，用 X API v2 真正发帖。凭据只从 Worker secret 读取，不写进提示词。 */
export async function executeTweet(input: {
  env: ExternalEnv;
  text: string;
  fetcher?: typeof fetch;
}): Promise<TweetResult> {
  const missing = twitterMissing(input.env);
  if (missing.length) {
    throw new ServiceError(
      `${missingMessage("推特发帖", missing)}请在 Cloudflare dashboard 打开 Worker virtual-software-company 的 Settings → Variables and Secrets，添加 secret X_ACCESS_TOKEN。令牌在 https://developer.x.com 创建应用后签发，需要 tweet.write 权限的用户访问令牌。`,
      409,
    );
  }
  const text = clipTweet(input.text);
  if (!text) throw new ServiceError("推特发帖失败：没有可发布的草稿", 409);

  const fetcher = input.fetcher ?? fetch;
  const res = await fetcher(X_TWEETS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.env.X_ACCESS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text }),
  });
  const raw = await res.text();
  let body: { data?: { id?: string; text?: string }; detail?: string; title?: string; errors?: { message?: string }[] } = {};
  try {
    body = raw ? (JSON.parse(raw) as typeof body) : {};
  } catch {
    body = { detail: raw.slice(0, 200) };
  }
  if (!res.ok) {
    const detail = body.detail || body.title || body.errors?.[0]?.message || raw.slice(0, 200);
    throw new ServiceError(`推特发帖失败：X API 返回 ${res.status}：${detail}`, 502);
  }
  const tweetId = body.data?.id;
  if (!tweetId) throw new ServiceError("推特发帖失败：X API 没有返回帖子编号", 502);
  return {
    executed: true,
    message: `已发布推特 ${tweetId}`,
    tweetId,
    url: `https://x.com/i/web/status/${tweetId}`,
  };
}
