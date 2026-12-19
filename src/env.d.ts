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
}
