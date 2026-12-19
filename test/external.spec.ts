import { describe, expect, it } from "vitest";
import { executeAdSpend } from "../src/external/ads";
import { adsMissing, deployMissing, quoteMissing } from "../src/external/config";
import { executeExternalQuote } from "../src/external/quote";
import { parseMoney } from "../src/external/limits";
import { startPublicDeploy } from "../src/external/deploy";

describe("金额解析", () => {
  it("能从 CEO 批准原文取出预算和价格", () => {
    expect(parseMoney("500 元")).toBe(500);
    expect(parseMoney("¥1,200.50")).toBe(1200.5);
    expect(parseMoney("待定")).toBeNull();
  });
});

describe("缺外部账号时明确失败", () => {
  it("列出公开部署缺少的 Cloudflare 与 GitHub 凭据", () => {
    expect(deployMissing({})).toEqual([
      "GITHUB_TOKEN（读取产品仓库并触发部署工作流）",
      "CLOUDFLARE_API_TOKEN（部署本项目 Cloudflare Worker）",
      "CLOUDFLARE_ACCOUNT_ID",
    ]);
  });

  it("列出投放缺少的广告账户或接口", () => {
    expect(adsMissing({})).toEqual(["ADS_API_URL（广告投放接口）", "ADS_API_TOKEN", "ADS_ACCOUNT_ID（广告账户）"]);
  });

  it("列出报价缺少的发信和收款通道", () => {
    expect(quoteMissing({}).join("")).toContain("发信通道");
    expect(quoteMissing({}).join("")).toContain("收款通道");
  });

  it("没有广告接口时拒绝投放，不假装已花费", async () => {
    await expect(
      executeAdSpend({ env: {}, slug: "x", name: "x", budgetLimit: "100 元", plan: "", creatives: "" }),
    ).rejects.toThrow("缺少 ADS_API_URL");
  });

  it("没有发信或收款通道时拒绝报价", async () => {
    await expect(
      executeExternalQuote({ env: {}, slug: "x", name: "x", priceLimit: "99 元", quoteDraft: "建议 99 元" }),
    ).rejects.toThrow("发信通道");
  });

  it("没有 Cloudflare 凭据时拒绝公开部署", async () => {
    await expect(
      startPublicDeploy({ env: { GITHUB_TOKEN: "t" }, slug: "demo", repoUrl: "https://github.com/mon2026/demo", testVerdict: "通过" }),
    ).rejects.toThrow("CLOUDFLARE_API_TOKEN");
  });

  it("测试未通过不能公开部署", async () => {
    await expect(
      startPublicDeploy({
        env: { GITHUB_TOKEN: "t", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", GITHUB_OWNER: "mon2026" },
        slug: "demo",
        repoUrl: "https://github.com/mon2026/demo",
        testVerdict: "未测试",
      }),
    ).rejects.toThrow("测试未通过");
  });
});

describe("预算和价格边界", () => {
  it("广告接口回报花费超过预算时失败", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ campaignId: "c", spent: 800 }), { status: 200 })) as typeof fetch;
    await expect(
      executeAdSpend({
        env: { ADS_API_URL: "https://ads.mock.test/campaigns", ADS_API_TOKEN: "t", ADS_ACCOUNT_ID: "a" },
        slug: "x",
        name: "x",
        budgetLimit: "500 元",
        plan: "",
        creatives: "",
        fetcher,
      }),
    ).rejects.toThrow("超过批准预算");
  });

  it("报价超出价格边界时拒绝发出", async () => {
    await expect(
      executeExternalQuote({
        env: {
          RESEND_API_KEY: "t",
          QUOTE_FROM_EMAIL: "sales@example.com",
          STRIPE_SECRET_KEY: "t",
          QUOTE_RECIPIENT: "buyer@example.com",
        },
        slug: "x",
        name: "x",
        priceLimit: "99 元",
        quoteDraft: "建议 199 元",
      }),
    ).rejects.toThrow("超出 CEO 批准的价格边界");
  });
});
