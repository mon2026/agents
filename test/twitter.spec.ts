import { describe, expect, it } from "vitest";
import { ServiceError } from "../src/engineering";
import type { ExternalEnv } from "../src/external/config";
import { executeTweet } from "../src/external/twitter";

const fetcher = (status: number, body: unknown) =>
  (() => Promise.resolve(new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;

describe("推特发帖错误提示", () => {
  const env = { X_ACCESS_TOKEN: "test-x-token" } as ExternalEnv;

  it("令牌缺失时明确提示配置 X_ACCESS_TOKEN", async () => {
    const err = await executeTweet({ env: {} as ExternalEnv, text: "你好" }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.status).toBe(409);
    expect(err.message).toContain("缺少 X_ACCESS_TOKEN");
    expect(err.message).toContain("Cloudflare dashboard");
  });

  it("令牌已配置但 X 返回 402：提示额度不足和充值地址，不再误导配置令牌", async () => {
    const err = await executeTweet({
      env,
      text: "你好",
      fetcher: fetcher(402, {
        type: "https://api.x.com/2/problems/insufficient-credits",
        title: "Insufficient Credits",
        detail: "credits depleted",
        status: 402,
        billing_url: "https://console.x.com/billing/credits",
      }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceError);
    expect(err.message).toContain("X API 额度不足");
    expect(err.message).toContain("预付 credits 计费");
    expect(err.message).toContain("https://console.x.com/billing/credits");
    expect(err.message).not.toContain("X_ACCESS_TOKEN");
  });

  it("402 响应体没有 billing_url 时默认指向 console.x.com", async () => {
    const err = await executeTweet({
      env,
      text: "你好",
      fetcher: fetcher(402, { title: "Insufficient Credits", detail: "credits depleted" }),
    }).catch((e) => e);
    expect(err.message).toContain("请到 console.x.com 充值后重试");
    expect(err.message).not.toContain("X_ACCESS_TOKEN");
  });

  it("其他失败码保留「X API 返回 <status>：<detail>」格式", async () => {
    const e401 = await executeTweet({
      env,
      text: "你好",
      fetcher: fetcher(401, { title: "Unauthorized", detail: "Invalid token" }),
    }).catch((e) => e);
    expect(e401.message).toBe("推特发帖失败：X API 返回 401：Invalid token");
    const e429 = await executeTweet({
      env,
      text: "你好",
      fetcher: fetcher(429, { detail: "Too Many Requests" }),
    }).catch((e) => e);
    expect(e429.message).toBe("推特发帖失败：X API 返回 429：Too Many Requests");
  });

  it("正常发帖不受影响", async () => {
    const r = await executeTweet({ env, text: "你好", fetcher: fetcher(201, { data: { id: "t-1", text: "你好" } }) });
    expect(r).toMatchObject({ executed: true, tweetId: "t-1", url: "https://x.com/i/web/status/t-1" });
  });
});
