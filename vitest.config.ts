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
        },
        outboundService: mockServices,
      },
    }),
  ],
  test: {
    testTimeout: 20000,
  },
});
