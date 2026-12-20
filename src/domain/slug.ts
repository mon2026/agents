/** 从项目名生成 slug；中文名没有拉丁字符时用随机 id 兜底。 */
export function makeSlug(raw: string | undefined, name: string): string {
  if (raw?.trim()) return raw.trim();
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (base.length >= 3) return base;
  const rand = crypto.getRandomValues(new Uint8Array(3));
  return `idea-${[...rand].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
