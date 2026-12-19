/**
 * 可选的 Notion 同步。只有同时配置 NOTION_TOKEN 和 NOTION_PARENT_PAGE_ID 时才启用；
 * 每个想法在总页下建立自己的项目页，交接物作为项目页的子页面。
 */

const NOTION_API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const MAX_TEXT = 1900;
const MAX_BLOCKS_PER_CALL = 100;

export interface NotionEnv {
  NOTION_TOKEN?: string;
  NOTION_PARENT_PAGE_ID?: string;
}

export function notionEnabled(env: NotionEnv): boolean {
  return Boolean(env.NOTION_TOKEN && env.NOTION_PARENT_PAGE_ID);
}

type RichText = { type: "text"; text: { content: string } };
type Block = Record<string, unknown> & { type: string };

function rich(text: string): RichText[] {
  const out: RichText[] = [];
  for (let i = 0; i < text.length; i += MAX_TEXT) {
    out.push({ type: "text", text: { content: text.slice(i, i + MAX_TEXT) } });
  }
  return out.length ? out : [{ type: "text", text: { content: "" } }];
}

function block(type: string, text: string, extra: Record<string, unknown> = {}): Block {
  return { object: "block", type, [type]: { rich_text: rich(text), ...extra } };
}

/** 把交接物 Markdown 转成 Notion 块。只支持交接物用到的子集：标题、列表、待办、引用、表格行、段落。 */
export function markdownToBlocks(md: string): Block[] {
  const blocks: Block[] = [];
  for (const rawLine of md.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line.trim() || /^-{3,}$/.test(line.trim())) continue;
    if (/^\|\s*-{3}/.test(line)) continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
      blocks.push(block(`heading_${m[1].length}`, m[2]));
    } else if ((m = line.match(/^\s*- \[( |x)\]\s+(.*)$/i))) {
      blocks.push(block("to_do", m[2], { checked: m[1].toLowerCase() === "x" }));
    } else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
      blocks.push(block("bulleted_list_item", m[1]));
    } else if ((m = line.match(/^\s*\d+\.\s+(.*)$/))) {
      blocks.push(block("numbered_list_item", m[1]));
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      if (m[1].trim()) blocks.push(block("quote", m[1]));
    } else if (line.startsWith("|")) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      blocks.push(block("paragraph", cells.join(" ｜ ")));
    } else {
      blocks.push(block("paragraph", line));
    }
  }
  return blocks;
}

export class NotionClient {
  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetcher(`${NOTION_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Notion ${method} ${path} 失败：${res.status} ${text.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  async createPage(parentPageId: string, title: string, markdown: string): Promise<string> {
    const blocks = markdownToBlocks(markdown);
    const page = await this.call<{ id: string }>("POST", "/pages", {
      parent: { page_id: parentPageId },
      properties: { title: { title: rich(title) } },
      children: blocks.slice(0, MAX_BLOCKS_PER_CALL),
    });
    for (let i = MAX_BLOCKS_PER_CALL; i < blocks.length; i += MAX_BLOCKS_PER_CALL) {
      await this.call("PATCH", `/blocks/${page.id}/children`, {
        children: blocks.slice(i, i + MAX_BLOCKS_PER_CALL),
      });
    }
    return page.id;
  }

  async archivePage(pageId: string): Promise<void> {
    await this.call("PATCH", `/pages/${pageId}`, { archived: true });
  }

  /** 交接物更新时：归档旧页，新建一页，避免逐块比对。 */
  async replacePage(parentPageId: string, oldPageId: string | null | undefined, title: string, markdown: string) {
    if (oldPageId) {
      try {
        await this.archivePage(oldPageId);
      } catch {
        // 旧页可能已被人手动删除，不阻塞新稿写入。
      }
    }
    return this.createPage(parentPageId, title, markdown);
  }
}
