import * as NodeCrypto from "node:crypto";

import type { Db } from "./db.ts";
import type { GithubApi } from "./github.ts";
import type { Relay } from "./relay.ts";
import { createExperts } from "./experts.ts";
import { createTasks, fail, json } from "./tasks.ts";
import { createWebhooks } from "./webhooks.ts";

const SESSION_DAYS = 30;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 64 * 1024;

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

interface Caller {
  readonly id: number;
  readonly login: string;
}

/** Skills are Claude Code `SKILL.md` files: YAML frontmatter whose `name` matches the skill name. */
export function validateSkill(name: string, content: string): string | null {
  if (!SLUG.test(name)) return "invalid skill name";
  if (Buffer.byteLength(content) > MAX_SKILL_BYTES) return "skill too large";
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (front === undefined) return "SKILL.md needs YAML frontmatter";
  const declared = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(front)?.[1];
  if (declared !== name) return "frontmatter name must match the skill name";
  if (!/^description:\s*\S/m.test(front)) return "frontmatter needs a description";
  return null;
}

export function createHub(deps: {
  readonly db: Db;
  readonly github: GithubApi;
  readonly relay: Relay;
  readonly now?: () => Date;
  readonly linkTimeoutMs?: number;
}) {
  const { db, github, relay } = deps;
  const tasks = createTasks({
    db,
    relay,
    ...(deps.linkTimeoutMs === undefined ? {} : { linkTimeoutMs: deps.linkTimeoutMs }),
  });
  const webhooks = createWebhooks({ db, relay });
  const experts = createExperts({ db, relay });
  const now = deps.now ?? (() => new Date());

  const one = async <T>(sql: string, params: ReadonlyArray<unknown>) =>
    (await db.query<T>(sql, params)).rows[0];

  async function authenticate(token: string): Promise<Caller | null> {
    return (
      (await one<Caller>(
        `SELECT u.id, u.login FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > $2`,
        [sha256(token), now()],
      )) ?? null
    );
  }

  const caller = (req: Request) => {
    const token = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    return token === undefined ? Promise.resolve(null) : authenticate(token);
  };

  const roleIn = async (userId: number, org: string) =>
    (await one<{ id: number; role: "admin" | "member" }>(
      `SELECT o.id, m.role FROM orgs o JOIN org_members m ON m.org_id = o.id
         WHERE o.github_login = $1 AND m.user_id = $2`,
      [org, userId],
    )) ?? null;

  async function upsertUser(gh: { id: number; login: string; name?: string | null }) {
    const row = await one<{ id: number }>(
      `INSERT INTO users (github_id, login, name) VALUES ($1, $2, $3)
       ON CONFLICT (github_id) DO UPDATE SET login = EXCLUDED.login, name = EXCLUDED.name
       RETURNING id`,
      [gh.id, gh.login, gh.name ?? null],
    );
    return row!.id;
  }

  const upsertMember = (orgId: number, userId: number, role: "admin" | "member") =>
    db.query(
      `INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [orgId, userId, role],
    );

  /** Mirrors GitHub org membership. Members who left GitHub lose access here too. */
  async function syncMembers(orgId: number, ghToken: string, org: string) {
    const members = await github.orgMembers(ghToken, org);
    const keep: Array<number> = [];
    for (const m of members) {
      const userId = await upsertUser(m);
      keep.push(userId);
      await upsertMember(orgId, userId, m.role);
    }
    await db.query(
      `DELETE FROM org_members WHERE org_id = $1 AND NOT (user_id = ANY($2::bigint[]))`,
      [orgId, keep],
    );
    return members.length;
  }

  /** GitHub decides who may enter: the caller's own status in `org`, checked live at each sign-in. */
  async function login(req: Request) {
    const body = (await req.json().catch(() => ({}))) as { token?: string; org?: string };
    if (!body.token) return fail(400, "token required");
    const gh = await github.user(body.token);
    if (gh === null) return fail(401, "invalid GitHub token");
    const userId = await upsertUser(gh);
    if (body.org) {
      const org = body.org.toLowerCase();
      const role = await github.membership(body.token, org);
      if (role === null) return fail(403, `not an active member of ${org} on GitHub`);
      const orgId =
        (await one<{ id: number }>("SELECT id FROM orgs WHERE github_login = $1", [org]))?.id ??
        (role === "admin"
          ? (await one<{ id: number }>("INSERT INTO orgs (github_login) VALUES ($1) RETURNING id", [
              org,
            ]))!.id
          : null);
      if (orgId === null) return fail(403, `a GitHub admin of ${org} must sign in first`);
      await upsertMember(orgId, userId, role);
    }
    const session = NodeCrypto.randomBytes(32).toString("base64url");
    const expires = new Date(now().getTime() + SESSION_DAYS * 86_400_000);
    await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)", [
      sha256(session),
      userId,
      expires,
    ]);
    return json(200, { token: session, expiresAt: expires.toISOString(), login: gh.login });
  }

  async function skillList(orgId: number, projectId: number | null) {
    return (
      await db.query<{ name: string; version: number; content: string; project: string | null }>(
        `SELECT s.name, s.version, s.content, p.name AS project
         FROM skills s LEFT JOIN projects p ON p.id = s.project_id
         WHERE s.org_id = $1 AND (s.project_id IS NULL OR s.project_id = $2::bigint)
         ORDER BY s.project_id NULLS FIRST, s.name`,
        [orgId, projectId],
      )
    ).rows;
  }

  async function putSkill(input: {
    orgId: number;
    projectId: number | null;
    name: string;
    content: string;
    userId: number;
  }) {
    const row = await one<{ version: number }>(
      `INSERT INTO skills (org_id, project_id, name, content, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, COALESCE(project_id, 0), name)
       DO UPDATE SET content = EXCLUDED.content, version = skills.version + 1,
                     updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING version`,
      [input.orgId, input.projectId, input.name, input.content, input.userId],
    );
    return row!.version;
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    if (method === "POST" && path === "/v1/auth/github") return login(req);

    // Public on purpose: forges cannot log in, so each delivery proves itself by signature.
    const hookRoute = /^\/v1\/hooks\/([0-9a-f-]{36})$/.exec(path);
    if (method === "POST" && hookRoute !== null) return webhooks(hookRoute[1]!, req);

    const me = await caller(req);
    if (me === null) return fail(401, "unauthorized");

    // Link a GitHub org: the caller proves membership live, then members are mirrored.
    if (method === "POST" && path === "/v1/orgs") {
      const body = (await req.json().catch(() => ({}))) as {
        githubLogin?: string;
        githubToken?: string;
      };
      if (!body.githubLogin || !body.githubToken)
        return fail(400, "githubLogin and githubToken required");
      const org = body.githubLogin.toLowerCase();
      const role = await github.membership(body.githubToken, org);
      if (role === null) return fail(403, "not an active member of that GitHub org");
      const existing = await one<{ id: number }>("SELECT id FROM orgs WHERE github_login = $1", [
        org,
      ]);
      if (existing === undefined && role !== "admin")
        return fail(403, "only an org admin can link it");
      const orgId =
        existing?.id ??
        (await one<{ id: number }>("INSERT INTO orgs (github_login) VALUES ($1) RETURNING id", [
          org,
        ]))!.id;
      const count = await syncMembers(orgId, body.githubToken, org);
      return json(200, { org, members: count });
    }

    if (method === "GET" && path === "/v1/tasks/pending") return tasks.pending(me);

    const linkAnswer = /^\/v1\/links\/([0-9a-f-]{36})$/.exec(path);
    if (method === "POST" && linkAnswer !== null) {
      return tasks.answerLink(
        me,
        linkAnswer[1]!,
        (await req.json().catch(() => ({}))) as Record<string, any>,
      );
    }

    const taskRoute = /^\/v1\/tasks\/([0-9a-f-]{36})(\/respond|\/progress|\/cancel)?$/.exec(path);
    if (taskRoute !== null) {
      const id = taskRoute[1]!;
      const body =
        method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, any>) : {};
      if (method === "GET" && taskRoute[2] === undefined) return tasks.get(me, id);
      if (method === "POST" && taskRoute[2] === "/respond")
        return tasks.respond(me, id, body.accept === true);
      if (method === "POST" && taskRoute[2] === "/progress") return tasks.progress(me, id, body);
      if (method === "POST" && taskRoute[2] === "/cancel") return tasks.cancel(me, id);
      return fail(404, "not found");
    }

    const orgRoute = /^\/v1\/orgs\/([a-z0-9-]+)(\/.*)?$/.exec(path);
    if (orgRoute === null) return fail(404, "not found");
    const org = orgRoute[1]!;
    const rest = orgRoute[2] ?? "";
    const membership = await roleIn(me.id, org);
    if (membership === null) return fail(403, "not a member of this org");

    if (method === "POST" && rest === "/sync") {
      const { githubToken } = (await req.json().catch(() => ({}))) as { githubToken?: string };
      if (!githubToken) return fail(400, "githubToken required");
      if ((await github.membership(githubToken, org)) === null)
        return fail(403, "not a GitHub org member");
      return json(200, { members: await syncMembers(membership.id, githubToken, org) });
    }

    if (method === "PUT" && rest === "/policy") {
      return tasks.putPolicy(
        me,
        membership.id,
        (await req.json().catch(() => ({}))) as Record<string, any>,
      );
    }
    if (method === "GET" && rest === "/policy") return tasks.policies(me, membership.id);
    if (method === "POST" && rest === "/links") {
      return tasks.requestLink(
        me,
        membership.id,
        (await req.json().catch(() => ({}))) as Record<string, any>,
      );
    }
    if (method === "GET" && rest === "/tasks") return tasks.history(me, membership.id);
    if (method === "POST" && rest === "/tasks") {
      return tasks.create(
        me,
        membership.id,
        (await req.json().catch(() => ({}))) as Record<string, any>,
      );
    }

    if (method === "GET" && rest === "/members") {
      const rows = (
        await db.query<{
          id: number;
          login: string;
          name: string | null;
          role: string;
          running: number;
        }>(
          `SELECT u.id, u.login, u.name, m.role,
             (SELECT count(*)::int FROM tasks t
              WHERE t.to_user = u.id AND t.org_id = m.org_id
                AND t.status IN ('accepted', 'running')) AS running
           FROM org_members m JOIN users u ON u.id = m.user_id
           WHERE m.org_id = $1 ORDER BY u.login`,
          [membership.id],
        )
      ).rows;
      return json(200, {
        members: rows.map(({ id, ...member }) => ({
          ...member,
          online: relay.isOnline(id),
          self: id === me.id,
        })),
      });
    }

    const expertiseRoute = /^\/projects\/([a-z0-9-]+)\/(expertise|experts)$/.exec(rest);
    if (method === "PUT" && expertiseRoute?.[2] === "expertise") {
      return experts.report(
        me,
        membership.id,
        expertiseRoute[1]!,
        (await req.json().catch(() => ({}))) as Record<string, any>,
      );
    }
    if (method === "GET" && expertiseRoute?.[2] === "experts") {
      const path = url.searchParams.get("path");
      if (!path) return fail(400, "path required");
      return experts.rank(membership.id, expertiseRoute[1]!, path);
    }

    // Admins turn on automatic review for a project; the reply carries the webhook to register.
    const reviewRoute = /^\/projects\/([a-z0-9-]+)\/review$/.exec(rest);
    if (method === "PUT" && reviewRoute !== null) {
      if (membership.role !== "admin") return fail(403, "only org admins can configure reviews");
      const body = (await req.json().catch(() => ({}))) as {
        provider?: string;
        reviewer?: string;
        autoApprove?: boolean;
      };
      if (body.provider !== "github" && body.provider !== "gitlab") {
        return fail(400, "provider must be github or gitlab");
      }
      const project = await one<{ id: number }>(
        "SELECT id FROM projects WHERE org_id = $1 AND name = $2",
        [membership.id, reviewRoute[1]],
      );
      if (project === undefined) return fail(404, "project not found");
      let reviewerId: number | null = null;
      if (body.reviewer !== undefined) {
        const reviewer = await one<{ id: number }>(
          `SELECT u.id FROM users u JOIN org_members m ON m.user_id = u.id
           WHERE m.org_id = $1 AND lower(u.login) = lower($2)`,
          [membership.id, body.reviewer],
        );
        if (reviewer === undefined) return fail(404, "reviewer is not in this org");
        reviewerId = reviewer.id;
      }
      const hook = (await one<{ key: string; secret: string }>(
        `INSERT INTO review_hooks (project_id, provider, secret, reviewer_id, auto_approve)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (project_id) DO UPDATE SET provider = EXCLUDED.provider,
           reviewer_id = EXCLUDED.reviewer_id, auto_approve = EXCLUDED.auto_approve
         RETURNING key, secret`,
        [
          project.id,
          body.provider,
          NodeCrypto.randomBytes(24).toString("hex"),
          reviewerId,
          body.autoApprove === true,
        ],
      ))!;
      return json(200, { url: `/v1/hooks/${hook.key}`, secret: hook.secret });
    }

    if (method === "POST" && rest === "/projects") {
      const { name, repoUrl } = (await req.json().catch(() => ({}))) as {
        name?: string;
        repoUrl?: string;
      };
      if (!name || !SLUG.test(name)) return fail(400, "invalid project name");
      await db.query(
        `INSERT INTO projects (org_id, name, repo_url) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, name) DO UPDATE SET repo_url = EXCLUDED.repo_url`,
        [membership.id, name, repoUrl ?? null],
      );
      return json(200, { name });
    }

    // Org skills: admins publish. Project skills: any org member publishes.
    const skillPut = /^(?:\/projects\/([a-z0-9-]+))?\/skills\/([^/]+)$/.exec(rest);
    if (method === "PUT" && skillPut !== null) {
      const [, projectName, name] = skillPut;
      if (projectName === undefined && membership.role !== "admin") {
        return fail(403, "only org admins can publish org-level skills");
      }
      const content = await req.text();
      const problem = validateSkill(name!, content);
      if (problem !== null) return fail(400, problem);
      const project =
        projectName === undefined
          ? null
          : await one<{ id: number }>("SELECT id FROM projects WHERE org_id = $1 AND name = $2", [
              membership.id,
              projectName,
            ]);
      if (project === undefined) return fail(404, "project not found");
      const version = await putSkill({
        orgId: membership.id,
        projectId: project?.id ?? null,
        name: name!,
        content,
        userId: me.id,
      });
      return json(200, { name, version });
    }

    // Everything a node needs: org skills plus, optionally, one project's skills.
    if (method === "GET" && rest === "/skills") {
      const projectName = url.searchParams.get("project");
      const project =
        projectName === null
          ? null
          : await one<{ id: number }>("SELECT id FROM projects WHERE org_id = $1 AND name = $2", [
              membership.id,
              projectName,
            ]);
      if (project === undefined) return fail(404, "project not found");
      return json(200, { skills: await skillList(membership.id, project?.id ?? null) });
    }

    return fail(404, "not found");
  }

  return { handle, authenticate };
}
