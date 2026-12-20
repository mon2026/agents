import { workerById } from "../harness/registry";
import { completeChat, DEFAULT_MODEL, type LlmEnv } from "../llm";
import type { HandoffSource } from "../domain/types";
import { executeRedditPost, REDDIT_TITLE_MAX } from "./reddit";
import { clipTweet, executeTweet } from "./twitter";
import { redditMissing, twitterMissing, type ExternalEnv } from "./config";

/**
 * 社媒发帖渠道注册表。类似 harness 的 worker 注册表：
 * 新增一个渠道（如 Telegram 频道）= 在 SOCIAL_CHANNELS 里加一条定义，
 * 决策编号、门禁、待批推送、健康检查、控制台展示全部自动生效。
 */

/** 各渠道的决策编号。加新渠道时在这里和下面的 SOCIAL_CHANNELS 各加一个编号。 */
export type SocialDecisionId = "D6" | "D7";

export interface SocialDraftBase {
  source: HandoffSource;
  model: string | null;
  updatedAt: string;
}

export interface XDraft extends SocialDraftBase {
  text: string;
}

export interface RedditDraft extends SocialDraftBase {
  title: string;
  body: string;
  subreddit: string;
}

export type SocialDraft = XDraft | RedditDraft;

export interface SocialChannel {
  id: string;
  name: string;
  decisionId: SocialDecisionId;
  decisionTitle: string;
  actionTitle: string;
  actionKind: `social_post:${string}`;
  /** 写进市场计划、供 LLM 选择是否开启的渠道介绍。 */
  description: string;
  /** 凭据缺失报错里会出现的特征（用于失败后给 CEO 的配置指引）。 */
  missingReasonPattern: RegExp;
  /** 给 CEO 的凭据配置指引。 */
  configHelp: string;
  credentialsMissing(env: ExternalEnv): string[];
  draftReady(draft: SocialDraft | null | undefined): boolean;
  generateDraft(
    env: LlmEnv,
    input: { name: string; idea: string; publicUrl?: string | null; socialDrafts?: string },
  ): Promise<SocialDraft>;
  /** 草稿渲染进工作副本的 Markdown 段落。 */
  renderDraftMarkdown(draft: SocialDraft, approved: boolean): string;
  execute(env: ExternalEnv, draft: SocialDraft): Promise<{ message: string; url: string }>;
}

function marketingSystemPrompt(): string {
  const worker = workerById("marketing");
  return (
    worker?.prompt ??
    "你是虚拟软件公司的市场与社交媒体运营专家。只写草稿，未经 CEO 批准不得对外发布。不要输出密钥或令牌。"
  );
}

// ---------- 推特（X）----------

function templateX(name: string, idea: string, publicUrl?: string | null): XDraft {
  const where = publicUrl ? ` 公开页：${publicUrl}` : "";
  return {
    text: clipTweet(`「${name}」草稿，未批准不得发布。${idea}。只介绍已经确认能做到的能力，不承诺收益。${where}`),
    source: "template",
    model: null,
    updatedAt: new Date().toISOString(),
  };
}

const X_CHANNEL: SocialChannel = {
  id: "x",
  name: "推特（X）",
  decisionId: "D6",
  decisionTitle: "是否在推特（X）发帖",
  actionTitle: "在推特发帖",
  actionKind: "social_post:x",
  description: "推特（X）：短文（280 字内），适合一句话亮点 + 链接，按次计费。",
  missingReasonPattern: /缺少 X_ACCESS_TOKEN/,
  configHelp:
    "请在 Cloudflare dashboard 为 virtual-software-company 配置 secret X_ACCESS_TOKEN。令牌在 https://developer.x.com 申请，需要 tweet.write。配好后告诉 Main 是否重试。",
  credentialsMissing: twitterMissing,
  draftReady: (draft) => Boolean(draft && "text" in draft && draft.text),
  async generateDraft(env, input) {
    const fallback = templateX(input.name, input.idea, input.publicUrl);
    const now = new Date().toISOString();
    if (env.LLM_MODE === "template") return { ...fallback, updatedAt: now };
    const result = await completeChat(env, [
      { role: "system", content: marketingSystemPrompt() },
      {
        role: "user",
        content: [
          `为项目「${input.name}」写一条推特（X）上线宣传草稿。`,
          `CEO 想法原文：${input.idea}`,
          input.publicUrl ? `公开地址：${input.publicUrl}` : "还没有公开地址，不要编造链接。",
          input.socialDrafts ? `已有社交媒体草稿摘要：${input.socialDrafts.slice(0, 800)}` : "",
          "要求：简体中文，不超过 280 字，不写价格，不承诺收益，不说成已经发布。只输出推特正文，不要标题，不要解释。",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ]);
    if (!result?.text.trim()) return { ...fallback, updatedAt: now };
    return {
      text: clipTweet(result.text.replace(/^["「]|["」]$/g, "")),
      source: result.source,
      model: result.model || DEFAULT_MODEL,
      updatedAt: now,
    };
  },
  renderDraftMarkdown(draft, approved) {
    const d = draft as XDraft;
    return `# 推特发帖草稿\n\n- 状态：${approved ? "CEO 已批准，按批准时正文发布" : "草稿，未批准不得发布"}\n- 生成方式：${d.source}${d.model ? `（${d.model}）` : ""}\n\n${d.text}\n`;
  },
  async execute(env, draft) {
    const result = await executeTweet({ env, text: (draft as XDraft).text });
    return { message: result.message, url: result.url };
  },
};

// ---------- Reddit ----------

export function validSubreddit(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_]{2,20}$/.test(name);
}

function templateReddit(name: string, idea: string, publicUrl?: string | null): RedditDraft {
  const where = publicUrl ? `\n\n公开页：${publicUrl}` : "";
  return {
    title: `「${name}」草稿，未批准不得发布`,
    body: `${idea}。只介绍已经确认能做到的能力，不承诺收益。${where}`,
    subreddit: "CryptoCurrency",
    source: "template",
    model: null,
    updatedAt: new Date().toISOString(),
  };
}

function parseRedditReply(text: string): { title: string; body: string; subreddit: string } | null {
  const title = /^标题[:：]\s*(.+)$/m.exec(text)?.[1]?.trim();
  const subreddit = /^版面[:：]\s*(.+)$/m.exec(text)?.[1]?.trim().replace(/^r\//i, "");
  const bodyMatch = /^正文[:：]\s*([\s\S]+)$/m.exec(text);
  if (!title || !bodyMatch || !subreddit) return null;
  const body = bodyMatch[1].trim();
  if (!body || !validSubreddit(subreddit)) return null;
  return { title: title.slice(0, REDDIT_TITLE_MAX), body, subreddit };
}

const REDDIT_CHANNEL: SocialChannel = {
  id: "reddit",
  name: "Reddit",
  decisionId: "D7",
  decisionTitle: "是否在 Reddit 发帖",
  actionTitle: "在 Reddit 发帖",
  actionKind: "social_post:reddit",
  description: "Reddit：文本帖（标题 + 正文 + 目标版面），适合社区分享式介绍，币圈社区（r/CryptoCurrency 等）是重点渠道，免费。",
  missingReasonPattern: /缺少 REDDIT/,
  configHelp:
    "请在 reddit.com/prefs/apps 创建 script 应用，并在 Cloudflare dashboard 为 virtual-software-company 配置 secret REDDIT_CLIENT_ID、REDDIT_CLIENT_SECRET、REDDIT_USERNAME、REDDIT_PASSWORD。配好后告诉 Main 是否重试。",
  credentialsMissing: redditMissing,
  draftReady: (draft) => Boolean(draft && "title" in draft && draft.title),
  async generateDraft(env, input) {
    const fallback = templateReddit(input.name, input.idea, input.publicUrl);
    const now = new Date().toISOString();
    if (env.LLM_MODE === "template") return { ...fallback, updatedAt: now };
    const result = await completeChat(env, [
      { role: "system", content: marketingSystemPrompt() },
      {
        role: "user",
        content: [
          `为项目「${input.name}」写一条 Reddit 文本帖上线宣传草稿，目标受众是币圈社区。`,
          `CEO 想法原文：${input.idea}`,
          input.publicUrl ? `公开地址：${input.publicUrl}` : "还没有公开地址，不要编造链接。",
          input.socialDrafts ? `已有社交媒体草稿摘要：${input.socialDrafts.slice(0, 800)}` : "",
          "要求：简体中文；适配 Reddit 文风（像社区成员分享，不像广告）；标题不超过 100 字；正文用 Markdown；标注目标版面（subreddit，币圈优先如 CryptoCurrency）；不写价格，不承诺收益，不说成已经发布，不诱导投资。",
          "输出三行，格式严格为：\n标题：<标题>\n版面：<subreddit，不带 r/ 前缀>\n正文：<正文>",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ]);
    const parsed = result?.text.trim() ? parseRedditReply(result.text) : null;
    if (!parsed || !result) return { ...fallback, updatedAt: now };
    return { ...parsed, source: result.source, model: result.model || DEFAULT_MODEL, updatedAt: now };
  },
  renderDraftMarkdown(draft, approved) {
    const d = draft as RedditDraft;
    return `# Reddit 发帖草稿\n\n- 状态：${approved ? "CEO 已批准，按批准时内容发布" : "草稿，未批准不得发布"}\n- 目标版面：r/${d.subreddit}\n- 生成方式：${d.source}${d.model ? `（${d.model}）` : ""}\n\n## ${d.title}\n\n${d.body}\n`;
  },
  async execute(env, draft) {
    const d = draft as RedditDraft;
    const result = await executeRedditPost({ env, title: d.title, body: d.body, subreddit: d.subreddit });
    return { message: result.message, url: result.url };
  },
};

/** 注册表。新增渠道：上面定义一个 channel，加进这个数组，并在 SocialDecisionId 里加编号。 */
export const SOCIAL_CHANNELS: readonly SocialChannel[] = [X_CHANNEL, REDDIT_CHANNEL];

export function socialChannelById(id: string): SocialChannel | undefined {
  return SOCIAL_CHANNELS.find((c) => c.id === id);
}

export function socialChannelByDecision(id: string): SocialChannel | undefined {
  return SOCIAL_CHANNELS.find((c) => c.decisionId === id);
}

export function socialChannelByActionKind(kind: string): SocialChannel | undefined {
  return SOCIAL_CHANNELS.find((c) => c.actionKind === kind);
}

export function isSocialActionKind(kind: string): kind is `social_post:${string}` {
  return kind.startsWith("social_post:") && Boolean(socialChannelByActionKind(kind));
}

/** health 用的各渠道配置状态。 */
export function socialChannelStatus(env: ExternalEnv): { id: string; name: string; configured: boolean }[] {
  return SOCIAL_CHANNELS.map((c) => ({ id: c.id, name: c.name, configured: c.credentialsMissing(env).length === 0 }));
}

// ---------- 项目级渠道开启（agent 建议为默认，CEO 可调）----------

export interface ChannelSelection {
  channels: string[];
  reason: string;
}

/** 市场与社交媒体运营根据项目特点建议开启哪些渠道；模板模式下开启全部。 */
export async function selectSocialChannels(
  env: LlmEnv,
  input: { name: string; idea: string; marketingPlan?: string },
): Promise<ChannelSelection> {
  const all = SOCIAL_CHANNELS.map((c) => c.id);
  if (env.LLM_MODE === "template") {
    return { channels: all, reason: "模板模式：默认开启全部已注册渠道。" };
  }
  const catalog = SOCIAL_CHANNELS.map((c) => `- ${c.id}：${c.description}`).join("\n");
  const result = await completeChat(env, [
    { role: "system", content: marketingSystemPrompt() },
    {
      role: "user",
      content: [
        `项目「${input.name}」准备做社媒宣传，请选择建议开启的发帖渠道。`,
        `CEO 想法原文：${input.idea}`,
        input.marketingPlan ? `市场与社交媒体计划摘要：${input.marketingPlan.slice(0, 1200)}` : "",
        `可选渠道：\n${catalog}`,
        "要求：只从可选渠道里选；考虑目标受众在哪里、每个渠道的成本和文风是否适合这个项目。",
        "输出两行，格式严格为：\n渠道：<id，逗号分隔>\n理由：<为什么开这些、为什么不开其他>",
      ]
        .filter(Boolean)
        .join("\n"),
    },
  ]);
  const text = result?.text ?? "";
  const ids = (/^渠道[:：]\s*(.+)$/m.exec(text)?.[1] ?? "")
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter((s) => all.includes(s));
  const reason = /^理由[:：]\s*(.+)$/m.exec(text)?.[1]?.trim() || "";
  if (!ids.length) return { channels: all, reason: reason || "模型没有给出有效选择，默认开启全部渠道。" };
  return { channels: [...new Set(ids)], reason };
}

// ---------- 项目社媒状态（草稿与批准快照，按渠道存）----------

export interface SocialState {
  /** 各渠道草稿，key 是渠道 id。 */
  drafts: Record<string, SocialDraft>;
  /** CEO 批准时冻结的草稿，发帖只使用这份。 */
  approved: Record<string, SocialDraft>;
}

export const EMPTY_SOCIAL: SocialState = { drafts: {}, approved: {} };

/** 兼容旧数据：tweetDraft/approvedText（以及 redditDraft/approvedReddit）迁移成按渠道存。 */
export function migrateSocialState(raw: unknown): SocialState {
  if (!raw || typeof raw !== "object") return { drafts: {}, approved: {} };
  const legacy = raw as {
    drafts?: Record<string, SocialDraft>;
    approved?: Record<string, SocialDraft>;
    tweetDraft?: { text: string; source: HandoffSource; model: string | null; updatedAt: string } | null;
    approvedText?: string | null;
    redditDraft?: RedditDraft | null;
    approvedReddit?: { title: string; body: string; subreddit: string } | null;
  };
  const drafts = { ...(legacy.drafts ?? {}) };
  const approved = { ...(legacy.approved ?? {}) };
  if (legacy.tweetDraft?.text && !drafts.x) drafts.x = legacy.tweetDraft;
  if (legacy.approvedText && !approved.x) {
    approved.x = { text: legacy.approvedText, source: "template", model: null, updatedAt: "" };
  }
  if (legacy.redditDraft?.title && !drafts.reddit) drafts.reddit = legacy.redditDraft;
  if (legacy.approvedReddit && !approved.reddit) {
    approved.reddit = { ...legacy.approvedReddit, source: "template", model: null, updatedAt: "" };
  }
  return { drafts, approved };
}
