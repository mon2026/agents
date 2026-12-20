import { Agent } from "agents";
import type { ProjectSummary, Stage } from "../domain/types";

type Row = { slug: string; name: string; stage: string; idea: string | null; created_at: string; updated_at: string };

/** 公司登记处：唯一实例 "hq"，负责 slug 唯一性和项目列表。项目内容只在各自的 ProjectAgent 里。 */
export class CompanyAgent extends Agent<Env> {
  async onStart() {
    this.sql`CREATE TABLE IF NOT EXISTS projects (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      stage TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS repos (url TEXT PRIMARY KEY, slug TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    const cols = this.sql<{ name: string }>`PRAGMA table_info(projects)`.map((c) => c.name);
    if (!cols.includes("idea")) this.sql`ALTER TABLE projects ADD COLUMN idea TEXT`;
  }

  /** 读取登记处的配置项（例如 Telegram 绑定的群）。 */
  async getSetting(key: string): Promise<string | null> {
    const rows = this.sql<{ value: string }>`SELECT value FROM settings WHERE key = ${key}`;
    return rows[0]?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    this.sql`INSERT INTO settings (key, value) VALUES (${key}, ${value})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }

  /** 一个产品仓库只属于一个项目；同一项目重复认领返回 true。 */
  claimRepo(slug: string, url: string): boolean {
    const key = url.toLowerCase();
    const owner = this.sql<{ slug: string }>`SELECT slug FROM repos WHERE url = ${key}`;
    if (owner.length) return owner[0].slug === slug;
    this.sql`INSERT INTO repos (url, slug) VALUES (${key}, ${slug})`;
    return true;
  }

  releaseRepo(slug: string, url: string): void {
    this.sql`DELETE FROM repos WHERE url = ${url.toLowerCase()} AND slug = ${slug}`;
  }

  validateStateChange(): void {
    throw new Error("登记处状态只能由服务端修改");
  }

  /** 原子地占用 slug；已存在时返回 false。idea 用于 Telegram 群消息的相似项目匹配。 */
  reserve(slug: string, name: string, idea: string, now: string): boolean {
    const existing = this.sql<Row>`SELECT slug FROM projects WHERE slug = ${slug}`;
    if (existing.length) return false;
    this.sql`INSERT INTO projects (slug, name, stage, idea, created_at, updated_at)
      VALUES (${slug}, ${name}, ${"intake"}, ${idea}, ${now}, ${now})`;
    return true;
  }

  release(slug: string): void {
    this.sql`DELETE FROM projects WHERE slug = ${slug}`;
  }

  updateStage(slug: string, stage: Stage, now: string): void {
    this.sql`UPDATE projects SET stage = ${stage}, updated_at = ${now} WHERE slug = ${slug}`;
  }

  list(): ProjectSummary[] {
    return this.sql<Row>`SELECT * FROM projects ORDER BY created_at DESC`.map((r) => ({
      slug: r.slug,
      name: r.name,
      stage: r.stage as Stage,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      idea: r.idea ?? undefined,
    }));
  }

  has(slug: string): boolean {
    return this.sql<Row>`SELECT slug FROM projects WHERE slug = ${slug}`.length > 0;
  }
}
