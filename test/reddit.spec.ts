import { describe, expect, it } from "vitest";
import { ServiceError } from "../src/engineering";
import type { ExternalEnv } from "../src/external/config";
import { executeRedditPost } from "../src/external/reddit";
import { SOCIAL_CHANNELS, socialChannelById, socialChannelByDecision } from "../src/external/social-channels";

const fetcher = (status: number, body: unknown) =>
  (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;

const env = {
  REDDIT_CLIENT_ID: "test-reddit-id",
  REDDIT_CLIENT_SECRET: "test-reddit-secret",
  REDDIT_USERNAME: "test-reddit-user",
  REDDIT_PASSWORD: "test-reddit-pass",
} as ExternalEnv;

describe("Reddit 发帖", () => {
  it("缺凭据时明确列出缺哪些 secret，不假装发过", async () => {
    const err = await executeRedditPost({ env: {} as ExternalEnv, title: "t", body: "b", subreddit: "CryptoCurrency" }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.status).toBe(409);
    expect(err.message).toContain("缺少 REDDIT_CLIENT_ID");
    expect(err.message).toContain("reddit.com/prefs/apps");
    expect(err.message).toContain("REDDIT_PASSWORD");
  });

  it("凭据齐全时走密码模式取令牌并提交 self 帖", async () => {
    const calls: { url: string; auth?: string; body?: unknown }[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, auth: init?.headers ? Object.values(init.headers)[0] : undefined, body: init?.body });
      if (url === "https://www.reddit.com/api/v1/access_token") {
        return new Response(JSON.stringify({ access_token: "token-1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ json: { data: { id: "abc", url: "https://www.reddit.com/r/CryptoCurrency/comments/abc/x/" } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await executeRedditPost({
      env,
      title: "标题",
      body: "正文",
      subreddit: "CryptoCurrency",
      fetcher: f,
    });
    expect(result.executed).toBe(true);
    expect(result.url).toContain("https://www.reddit.com/");
    expect(calls[0].url).toBe("https://www.reddit.com/api/v1/access_token");
    expect(calls[0].auth).toContain("Basic ");
    expect(String(calls[1].body)).toContain("sr=CryptoCurrency");
    expect(String(calls[1].body)).toContain("kind=self");
  });
});

describe("社媒渠道注册表", () => {
  it("D6/D7 分别对应 X 和 Reddit，能按决策编号和动作类型反查", () => {
    expect(socialChannelByDecision("D6")?.id).toBe("x");
    expect(socialChannelByDecision("D7")?.id).toBe("reddit");
    expect(socialChannelById("reddit")?.actionKind).toBe("social_post:reddit");
    expect(SOCIAL_CHANNELS.map((c) => c.name)).toEqual(["推特（X）", "Reddit"]);
  });

  it("缺凭据的渠道在 health 里显示未配置，并给出 CEO 配置指引", () => {
    const reddit = socialChannelById("reddit")!;
    const missing = reddit.credentialsMissing({} as ExternalEnv);
    expect(missing.join("、")).toContain("REDDIT_CLIENT_ID");
    expect(reddit.missingReasonPattern.test(`Reddit 发帖失败：缺少 ${missing.join("、")}`)).toBe(true);
    expect(reddit.configHelp).toContain("REDDIT_CLIENT_SECRET");
  });
});
