import { workerById } from "./harness/registry";
import { completeChat, DEFAULT_MODEL, type LlmEnv } from "./llm";
import { clipTweet } from "./external/twitter";
import type { HandoffSource } from "./domain/types";

export interface TweetDraft {
  text: string;
  source: HandoffSource;
  model: string | null;
  updatedAt: string;
}

export interface SocialState {
  tweetDraft: TweetDraft | null;
  /** CEO 批准 D6 时冻结的正文。发帖只使用这份，避免批准后草稿被改掉。 */
  approvedText: string | null;
}

export const EMPTY_SOCIAL: SocialState = { tweetDraft: null, approvedText: null };

export function templateTweet(name: string, idea: string, publicUrl?: string | null): string {
  const where = publicUrl ? ` 公开页：${publicUrl}` : "";
  return clipTweet(`「${name}」草稿，未批准不得发布。${idea}。只介绍已经确认能做到的能力，不承诺收益。${where}`);
}

/** 市场与社交媒体运营用模型写一条待批准的推特草稿。提示词不含任何密钥。 */
export async function generateTweetDraft(
  env: LlmEnv,
  input: {
    name: string;
    idea: string;
    publicUrl?: string | null;
    socialDrafts?: string;
  },
): Promise<TweetDraft> {
  const fallback = templateTweet(input.name, input.idea, input.publicUrl);
  const now = new Date().toISOString();
  if (env.LLM_MODE === "template") {
    return { text: fallback, source: "template", model: null, updatedAt: now };
  }

  const worker = workerById("marketing");
  const result = await completeChat(env, [
    {
      role: "system",
      content:
        worker?.prompt ??
        "你是虚拟软件公司的市场与社交媒体运营专家。只写草稿，未经 CEO 批准不得对外发布。不要输出密钥或令牌。",
    },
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

  if (!result?.text.trim()) {
    return { text: fallback, source: "template", model: null, updatedAt: now };
  }
  return {
    text: clipTweet(result.text.replace(/^["「]|["」]$/g, "")),
    source: result.source,
    model: result.model || DEFAULT_MODEL,
    updatedAt: now,
  };
}
