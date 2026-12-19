/** 从「500 元」「¥1,200.50」这类 CEO 原文里取出金额。取不出数字就视为无法执行。 */
export function parseMoney(text: string | undefined | null): number | null {
  if (!text) return null;
  const m = text.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function missingNames(pairs: [string, unknown][]): string[] {
  return pairs.filter(([, v]) => !v).map(([name]) => name);
}

export function missingMessage(action: string, missing: string[]): string {
  return `${action}失败：缺少 ${missing.join("、")}。没有接通这些账号或接口，系统不会假装已经执行。`;
}
