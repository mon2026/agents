import { ServiceError } from "../engineering";

/**
 * DeepSeek Search API（POST https://api.deepseek.com/v1/tools/search）：
 * 调研岗联网搜索用，返回结构化网页结果。搜索本身免费，用现有 DEEPSEEK_KEY 认证。
 * 文档：https://api-docs.deepseek.com/guides/search/
 */

export const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
  summary: string | null;
  date: string | null;
}

export async function deepseekWebSearch(
  env: { DEEPSEEK_KEY?: string },
  query: string,
  options: { count?: number; fetcher?: typeof fetch } = {},
): Promise<WebSearchResult[]> {
  if (!env.DEEPSEEK_KEY) throw new ServiceError("没有配置 DEEPSEEK_KEY，无法联网搜索", 409);
  const fetcher = options.fetcher ?? fetch;
  const res = await fetcher(DEEPSEEK_SEARCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.DEEPSEEK_KEY}` },
    body: JSON.stringify({ query, count: options.count ?? 6, need_content: false }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ServiceError(`DeepSeek 搜索失败（HTTP ${res.status}）：${text.slice(0, 200)}`, 502);
  }
  const data = (await res.json()) as {
    results?: { title?: string; url?: string; snippet?: string; summary?: string; date?: string }[];
  };
  return (data.results ?? [])
    .filter((r) => r.url && r.title)
    .map((r) => ({
      title: String(r.title).slice(0, 200),
      url: String(r.url),
      snippet: (r.snippet ?? "").slice(0, 400),
      summary: r.summary ? String(r.summary).slice(0, 400) : null,
      date: r.date ?? null,
    }));
}

/** 搜索结果格式化成交接物 prompt 里的资料段。 */
export function formatSearchResults(results: WebSearchResult[]): string {
  return results
    .map((r, i) => `[${i + 1}] ${r.title}${r.date ? `（${r.date}）` : ""}\n${r.url}\n${r.snippet || r.summary || ""}`)
    .join("\n\n");
}
