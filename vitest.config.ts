import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc", environment: "offline" },
      miniflare: {
        bindings: { CEO_TOKEN: "test-ceo-token", LLM_MODE: "template" },
      },
    }),
  ],
  test: {
    testTimeout: 20000,
  },
});
