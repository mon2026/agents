// 把 templates/*.md 打包成 src/templates.generated.ts，Worker 运行时不读文件系统。
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = new URL("../templates/", import.meta.url).pathname;
const out = new URL("../src/templates.generated.ts", import.meta.url).pathname;

const entries = readdirSync(dir)
  .filter((f) => f.endsWith(".md"))
  .sort()
  .map((f) => [f.replace(/\.md$/, ""), readFileSync(join(dir, f), "utf8")]);

const body = entries
  .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`)
  .join("\n");

writeFileSync(
  out,
  `// 由 scripts/build-templates.mjs 生成，请改 templates/*.md 后执行 npm run templates。\nexport const TEMPLATES: Record<string, string> = {\n${body}\n};\n`,
);
console.log(`wrote ${entries.length} templates -> ${out}`);
