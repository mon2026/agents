interface Env {
  /** 可选：Notion 内部集成令牌。未配置时不做 Notion 同步。 */
  NOTION_TOKEN?: string;
  /** 可选：DeepSeek API key。Workers AI 额度用完或调用失败时，交接物改用 DeepSeek 生成。 */
  DEEPSEEK_KEY?: string;
  /** 可选：DeepSeek 模型名，默认 deepseek-chat。 */
  DEEPSEEK_MODEL?: string;
  /** 可选：Cursor API key。CEO 批准开发后，研发用它启动 Cursor Cloud Agent 写代码。 */
  CURSOR_API_KEY?: string;
  /** 可选：能在 GITHUB_OWNER 名下建仓的 GitHub 令牌。未配置时由 CEO 建好仓库后在控制台填入地址。 */
  GITHUB_TOKEN?: string;
  /** 可选：Cursor 研发 agent 使用的模型；不填用账号默认模型。 */
  CURSOR_MODEL?: string;
  /** 可选：部署产品 Worker 的 Cloudflare API Token。D2 批准后公开部署需要。 */
  CLOUDFLARE_API_TOKEN?: string;
  /** 可选：Cloudflare 账号 ID。 */
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** 可选：广告投放接口地址。D3 批准后真正投放需要。 */
  ADS_API_URL?: string;
  ADS_API_TOKEN?: string;
  ADS_ACCOUNT_ID?: string;
  /** 可选：Resend 发信。D4 批准后对外报价需要发信通道。 */
  RESEND_API_KEY?: string;
  QUOTE_FROM_EMAIL?: string;
  EMAIL_API_URL?: string;
  EMAIL_API_TOKEN?: string;
  /** 可选：默认报价对象邮箱。没有真实客户时系统不会编造。 */
  QUOTE_RECIPIENT?: string;
  /** 可选：Stripe 收款。 */
  STRIPE_SECRET_KEY?: string;
  PAYMENT_API_URL?: string;
  PAYMENT_API_TOKEN?: string;
  /** 可选：X API v2 用户访问令牌。D6 批准后发推需要，权限含 tweet.write。 */
  X_ACCESS_TOKEN?: string;
  /** 可选：Telegram 机器人令牌。CEO 群聊通知和一键批准需要。 */
  TELEGRAM_BOT_TOKEN?: string;
  /** 可选：绑定的 CEO Telegram 群 chat id。不填时用群里 /bind 首次绑定的群。 */
  TELEGRAM_CHAT_ID?: string;
  /** 可选：Telegram webhook 的 secret_token。不填时复用 CEO_TOKEN。 */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** 可选：Reddit OAuth2 script 应用。D7 批准后发帖需要四项凭据齐全。 */
  REDDIT_CLIENT_ID?: string;
  REDDIT_CLIENT_SECRET?: string;
  REDDIT_USERNAME?: string;
  REDDIT_PASSWORD?: string;
}
