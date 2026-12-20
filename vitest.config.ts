import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { mockServices } from "./test/mock-services";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc", environment: "offline" },
      miniflare: {
        bindings: {
          CEO_TOKEN: "test-ceo-token",
          LLM_MODE: "template",
          CURSOR_API_KEY: "test-cursor-key",
          GITHUB_TOKEN: "test-github-token",
          CLOUDFLARE_API_TOKEN: "test-cf-token",
          CLOUDFLARE_ACCOUNT_ID: "test-account",
          ADS_API_URL: "https://ads.mock.test/campaigns",
          ADS_API_TOKEN: "test-ads-token",
          ADS_ACCOUNT_ID: "act-test",
          RESEND_API_KEY: "test-resend",
          QUOTE_FROM_EMAIL: "sales@example.com",
          QUOTE_RECIPIENT: "buyer@example.com",
          STRIPE_SECRET_KEY: "test-stripe",
          X_ACCESS_TOKEN: "test-x-token",
          TELEGRAM_BOT_TOKEN: "test-telegram-token",
          NOTION_TOKEN: "test-notion-token",
          REDDIT_CLIENT_ID: "test-reddit-id",
          REDDIT_CLIENT_SECRET: "test-reddit-secret",
          REDDIT_USERNAME: "test-reddit-user",
          REDDIT_PASSWORD: "test-reddit-pass",
        },
        outboundService: mockServices,
      },
    }),
  ],
  test: {
    testTimeout: 20000,
  },
});
