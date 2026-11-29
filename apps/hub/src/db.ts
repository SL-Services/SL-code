import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Satisfied by both `pg.Pool` (prod) and PGlite (tests) through the small wrappers below. */
export interface Db {
  readonly query: <T>(sql: string, params?: ReadonlyArray<unknown>) => Promise<{ rows: Array<T> }>;
  readonly exec: (sql: string) => Promise<unknown>;
}

const migrationsDir = join(import.meta.dirname, "..", "migrations");

export async function migrate(db: Db): Promise<void> {
  await db.exec("CREATE TABLE IF NOT EXISTS hub_migrations (name text PRIMARY KEY)");
  const done = new Set(
    (await db.query<{ name: string }>("SELECT name FROM hub_migrations")).rows.map((r) => r.name),
  );
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .toSorted()) {
    if (done.has(file)) continue;
    await db.exec(readFileSync(join(migrationsDir, file), "utf8"));
    await db.query("INSERT INTO hub_migrations (name) VALUES ($1)", [file]);
  }
}
