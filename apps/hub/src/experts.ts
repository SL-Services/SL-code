import type { Db } from "./db.ts";
import type { Relay } from "./relay.ts";
import { fail, json } from "./tasks.ts";

const MAX_DIRS = 500;
// A declared area outweighs any commit history, so what people say they own comes first.
const DECLARED_BONUS = 1_000_000;

interface Member {
  readonly userId: number;
  readonly login: string;
  /** Commit counts per directory ("apps/web", "apps/web/src"). */
  readonly dirs: Readonly<Record<string, number>>;
  readonly domains: ReadonlyArray<string>;
}

const prefixes = (path: string) => {
  const parts = path.split("/").filter(Boolean);
  return [1, 2].filter((n) => n <= parts.length).map((n) => parts.slice(0, n).join("/"));
};

const covers = (area: string, path: string) =>
  path === area || path.startsWith(`${area.replace(/\/$/, "")}/`);

/**
 * Ranks members for a path: commits in its directories (depth 2 counts double), plus a large
 * bonus for a declared domain covering it. Members with no signal for the path are left out.
 */
export function rankExperts(members: ReadonlyArray<Member>, path: string) {
  const [shallow, deep] = prefixes(path);
  return members
    .map((m) => {
      const declared = m.domains.some((area) => covers(area, path));
      const score =
        (shallow === undefined ? 0 : (m.dirs[shallow] ?? 0)) +
        (deep === undefined ? 0 : (m.dirs[deep] ?? 0) * 2) +
        (declared ? DECLARED_BONUS : 0);
      return { userId: m.userId, login: m.login, score, declared };
    })
    .filter((m) => m.score > 0)
    .toSorted((a, b) => b.score - a.score || a.login.localeCompare(b.login));
}

export function createExperts(deps: { readonly db: Db; readonly relay: Relay }) {
  const { db, relay } = deps;
  const project = async (orgId: number, name: string) =>
    (
      await db.query<{ id: number }>("SELECT id FROM projects WHERE org_id = $1 AND name = $2", [
        orgId,
        name,
      ])
    ).rows[0];

  return {
    /** A node reports its own user's history; it replaces whatever that user reported before. */
    async report(
      me: { id: number },
      orgId: number,
      projectName: string,
      body: { dirs?: Record<string, number>; domains?: Array<string> },
    ) {
      const p = await project(orgId, projectName);
      if (p === undefined) return fail(404, "project not found");
      const dirs = Object.entries(body.dirs ?? {}).filter(
        ([dir, n]) => dir !== "" && !dir.startsWith("/") && Number.isInteger(n) && n > 0,
      );
      if (dirs.length > MAX_DIRS) return fail(400, `at most ${MAX_DIRS} directories`);
      await db.query("DELETE FROM expertise WHERE project_id = $1 AND user_id = $2", [p.id, me.id]);
      for (const [dir, commits] of dirs) {
        await db.query(
          "INSERT INTO expertise (project_id, user_id, dir, commits) VALUES ($1, $2, $3, $4)",
          [p.id, me.id, dir, commits],
        );
      }
      if (body.domains !== undefined) {
        await db.query(
          `INSERT INTO member_domains (project_id, user_id, domains) VALUES ($1, $2, $3::text[])
           ON CONFLICT (project_id, user_id) DO UPDATE SET domains = EXCLUDED.domains`,
          [p.id, me.id, body.domains.filter((d) => typeof d === "string" && d !== "").slice(0, 50)],
        );
      }
      return json(200, { directories: dirs.length });
    },

    async rank(orgId: number, projectName: string, path: string) {
      const p = await project(orgId, projectName);
      if (p === undefined) return fail(404, "project not found");
      const people = (
        await db.query<{ id: number; login: string }>(
          `SELECT u.id, u.login FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1`,
          [orgId],
        )
      ).rows;
      const rows = (
        await db.query<{ user_id: number; dir: string; commits: number }>(
          "SELECT user_id, dir, commits FROM expertise WHERE project_id = $1",
          [p.id],
        )
      ).rows;
      const declared = (
        await db.query<{ user_id: number; domains: Array<string> }>(
          "SELECT user_id, domains FROM member_domains WHERE project_id = $1",
          [p.id],
        )
      ).rows;
      const members: Array<Member> = people.map((person) => ({
        userId: person.id,
        login: person.login,
        dirs: Object.fromEntries(
          rows.filter((r) => r.user_id === person.id).map((r) => [r.dir, r.commits]),
        ),
        domains: declared.find((d) => d.user_id === person.id)?.domains ?? [],
      }));
      return json(200, {
        experts: rankExperts(members, path)
          .slice(0, 3)
          .map(({ userId, login, declared: isDeclared }) => ({
            login,
            declared: isDeclared,
            online: relay.isOnline(userId),
          })),
      });
    },
  };
}
