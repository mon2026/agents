export interface ExternalEnv {
  GITHUB_TOKEN?: string;
  GITHUB_OWNER?: string;
  COMPANY_REPO?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  ADS_API_URL?: string;
  ADS_API_TOKEN?: string;
  ADS_ACCOUNT_ID?: string;
  RESEND_API_KEY?: string;
  QUOTE_FROM_EMAIL?: string;
  EMAIL_API_URL?: string;
  EMAIL_API_TOKEN?: string;
  QUOTE_RECIPIENT?: string;
  STRIPE_SECRET_KEY?: string;
  PAYMENT_API_URL?: string;
  PAYMENT_API_TOKEN?: string;
    /** X API v2 用户访问令牌，需 tweet.write。D6 批准后发帖使用。 */
    X_ACCESS_TOKEN?: string;
    /** Telegram 机器人令牌。CEO 群聊通知和一键批准使用。 */
    TELEGRAM_BOT_TOKEN?: string;
    /** 绑定的 CEO Telegram 群 chat id；不填时用群里 /bind 首次绑定的群。 */
    TELEGRAM_CHAT_ID?: string;
    /** Telegram webhook 的 secret_token；不填时复用 CEO_TOKEN。 */
    TELEGRAM_WEBHOOK_SECRET?: string;
    /** Reddit OAuth2 script 应用凭据。D7 批准后发帖使用。 */
    REDDIT_CLIENT_ID?: string;
    REDDIT_CLIENT_SECRET?: string;
    REDDIT_USERNAME?: string;
    REDDIT_PASSWORD?: string;
}

export const COMPANY_WORKER_NAME = "virtual-software-company";

export function deployMissing(env: ExternalEnv): string[] {
  const missing: string[] = [];
  if (!env.GITHUB_TOKEN) missing.push("GITHUB_TOKEN（读取产品仓库并触发部署工作流）");
  if (!env.CLOUDFLARE_API_TOKEN) missing.push("CLOUDFLARE_API_TOKEN（部署本项目 Cloudflare Worker）");
  if (!env.CLOUDFLARE_ACCOUNT_ID) missing.push("CLOUDFLARE_ACCOUNT_ID");
  return missing;
}

export function adsMissing(env: ExternalEnv): string[] {
  const missing: string[] = [];
  if (!env.ADS_API_URL) missing.push("ADS_API_URL（广告投放接口）");
  if (!env.ADS_API_TOKEN) missing.push("ADS_API_TOKEN");
  if (!env.ADS_ACCOUNT_ID) missing.push("ADS_ACCOUNT_ID（广告账户）");
  return missing;
}

export function emailConfigured(env: ExternalEnv): boolean {
  return Boolean((env.RESEND_API_KEY && env.QUOTE_FROM_EMAIL) || (env.EMAIL_API_URL && env.EMAIL_API_TOKEN));
}

export function paymentConfigured(env: ExternalEnv): boolean {
  return Boolean(env.STRIPE_SECRET_KEY || (env.PAYMENT_API_URL && env.PAYMENT_API_TOKEN));
}

export function quoteMissing(env: ExternalEnv): string[] {
  const missing: string[] = [];
  if (!emailConfigured(env)) {
    missing.push("发信通道（RESEND_API_KEY 与 QUOTE_FROM_EMAIL，或 EMAIL_API_URL 与 EMAIL_API_TOKEN）");
  }
  if (!paymentConfigured(env)) {
    missing.push("收款通道（STRIPE_SECRET_KEY，或 PAYMENT_API_URL 与 PAYMENT_API_TOKEN）");
  }
  return missing;
}

export function twitterMissing(env: ExternalEnv): string[] {
  const missing: string[] = [];
  if (!env.X_ACCESS_TOKEN) {
    missing.push("X_ACCESS_TOKEN（X API v2 用户访问令牌，需 tweet.write；在 https://developer.x.com 申请后写入 Cloudflare Worker secret）");
  }
  return missing;
}

export function telegramMissing(env: ExternalEnv): string[] {
  const missing: string[] = [];
  if (!env.TELEGRAM_BOT_TOKEN) {
    missing.push("TELEGRAM_BOT_TOKEN（Telegram 机器人令牌；在 Telegram 找 @BotFather 创建机器人后写入 Cloudflare Worker secret）");
  }
  return missing;
}

export function redditMissing(env: ExternalEnv): string[] {
  const missing: string[] = [];
  if (!env.REDDIT_CLIENT_ID || !env.REDDIT_CLIENT_SECRET || !env.REDDIT_USERNAME || !env.REDDIT_PASSWORD) {
    missing.push("REDDIT_CLIENT_ID、REDDIT_CLIENT_SECRET、REDDIT_USERNAME、REDDIT_PASSWORD（Reddit OAuth2 script 应用凭据；在 reddit.com/prefs/apps 创建后写入 Cloudflare Worker secret）");
  }
  return missing;
}

export function channelStatus(env: ExternalEnv) {
  return {
    cloudflareDeployConfigured: deployMissing(env).length === 0,
    adsConfigured: adsMissing(env).length === 0,
    quoteConfigured: quoteMissing(env).length === 0,
    telegramConfigured: telegramMissing(env).length === 0,
  };
}
