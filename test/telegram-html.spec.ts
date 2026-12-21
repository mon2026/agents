import { describe, expect, it } from "vitest";
import {
  escapeTelegramHtml,
  markdownToTelegramHtml,
  telegramNoticeHtml,
} from "../src/external/telegram";

describe("Telegram HTML 渲染", () => {
  it("HTML 转义", () => {
    expect(escapeTelegramHtml('a<b>&"c')).toBe("a&lt;b&gt;&amp;&quot;c");
  });

  it("标题加粗、引用斜体、去掉裸露符号", () => {
    const html = markdownToTelegramHtml("# 想法卡（草稿）\n\n> 项目：跑付平台｜岗位：产品经理");
    expect(html).toBe("<b>想法卡（草稿）</b>\n<i>项目：跑付平台｜岗位：产品经理</i>");
    expect(html).not.toMatch(/^#/m);
    expect(html).not.toMatch(/^>/m);
  });

  it("行内代码用 code 包裹（点按即复制），列表去掉反引号", () => {
    const html = markdownToTelegramHtml("- slug：`idea-2b6bdc`\n- 状态：`草稿`");
    expect(html).toBe("• slug：<code>idea-2b6bdc</code>\n• 状态：<code>草稿</code>");
    expect(html).not.toContain("`");
  });

  it("链接可点、加粗、待办勾选", () => {
    const html = markdownToTelegramHtml(
      "详见 [调研](https://example.com/a?b=1) 与 **重点**。\n- [x] 已完成\n- [ ] 未完成",
    );
    expect(html).toContain('<a href="https://example.com/a?b=1">调研</a>');
    expect(html).toContain("<b>重点</b>");
    expect(html).toContain("☑ 已完成");
    expect(html).toContain("☐ 未完成");
  });

  it("表格行合并、分隔行跳过", () => {
    const html = markdownToTelegramHtml("| 名称 | 定价 |\n| --- | --- |\n| A | 免费 |");
    expect(html).toBe("名称 ｜ 定价\nA ｜ 免费");
  });

  it("裸文本转义，slug 模式包 code（点按复制）", () => {
    const html = markdownToTelegramHtml("项目（idea-53eec0）与【tg-chat】以及 @alert 都可点按复制");
    expect(html).toContain("（<code>idea-53eec0</code>）");
    expect(html).toContain("【<code>tg-chat</code>】");
    expect(html).toContain("<code>@alert</code>");
  });

  it("超长内容按可见字符截断，不切断标签", () => {
    const md = Array.from({ length: 500 }, (_, i) => `- 第${i}行`).join("\n");
    const html = markdownToTelegramHtml(md, 200);
    expect(html).toContain("…（以上为节选）");
    expect(html.replace(/<[^>]+>/g, "").length).toBeLessThan(260);
    // 每行都是完整标签，没有半截
    expect(html.match(/<code>/g)?.length).toBe(html.match(/<\/code>/g)?.length);
  });

  it("短通知：转义 + slug 包 code", () => {
    const html = telegramNoticeHtml("【跑付平台】（idea-53eec0）指定文档已重做完成，见 <控制台>。");
    expect(html).toContain("（<code>idea-53eec0</code>）");
    expect(html).toContain("&lt;控制台&gt;");
    expect(html).not.toContain("【<code>跑付平台</code>】"); // 中文名不包 code
  });
});
