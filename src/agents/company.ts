import { Agent } from "agents";
import type { ProjectSummary, Stage } from "../domain/types";

type Row = { slug: string; name: string; stage: string; created_at: string; updated_at: string };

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
  }

  validateStateChange(): void {
    throw new Error("登记处状态只能由服务端修改");
  }

  /** 原子地占用 slug；已存在时返回 false。 */
  reserve(slug: string, name: string, now: string): boolean {
    const existing = this.sql<Row>`SELECT slug FROM projects WHERE slug = ${slug}`;
    if (existing.length) return false;
    this.sql`INSERT INTO projects (slug, name, stage, created_at, updated_at)
      VALUES (${slug}, ${name}, ${"intake"}, ${now}, ${now})`;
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
    }));
  }

  has(slug: string): boolean {
    return this.sql<Row>`SELECT slug FROM projects WHERE slug = ${slug}`.length > 0;
  }
}
