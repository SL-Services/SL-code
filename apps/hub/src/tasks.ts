import * as NodeCrypto from "node:crypto";

import type { Db } from "./db.ts";
import type { Relay } from "./relay.ts";

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const fail = (status: number, error: string) => json(status, { error });

interface User {
  readonly id: number;
  readonly login: string;
}

type Delegation = "deny" | "ask" | "auto";
const DELEGATIONS = new Set<string>(["deny", "ask", "auto"]);
const SLUG = /^[a-z0-9-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_PROMPT = 32 * 1024;

interface TaskRow {
  id: string;
  org_id: number;
  project: string | null;
  kind: "qa" | "delegate" | "control";
  from_user: number;
  to_user: number;
  prompt: string;
  status: string;
  result: string | null;
  branch: string | null;
  session: string | null;
}

const publicTask = (t: TaskRow) => ({
  id: t.id,
  kind: t.kind,
  project: t.project,
  status: t.status,
  result: t.result,
  branch: t.branch,
  session: t.session,
});

/** Delegation and Q&A between members: policy checks, the HITL handshake, and relaying. */
type LinkAnswer =
  | { readonly urls: Array<string>; readonly code: string }
  | { readonly error: string };

const isLinkAnswer = (body: Record<string, any>): body is LinkAnswer =>
  typeof body.error === "string"
    ? body.error.length <= 500
    : typeof body.code === "string" &&
      body.code.length <= 200 &&
      Array.isArray(body.urls) &&
      body.urls.length > 0 &&
      body.urls.length <= 8 &&
      body.urls.every((url: unknown) => typeof url === "string" && /^https?:\/\/\S+$/.test(url));

export function createTasks(deps: {
  readonly db: Db;
  readonly relay: Relay;
  readonly linkTimeoutMs?: number;
}) {
  const { db, relay } = deps;
  // A link code waits here only until the asker gets it: the Hub never stores one.
  const linkRequests = new Map<string, { to: number; answer: (answer?: LinkAnswer) => void }>();
  const one = async <T>(sql: string, params: ReadonlyArray<unknown>) =>
    (await db.query<T>(sql, params)).rows[0];

  const userByLogin = (orgId: number, login: string) =>
    one<User>(
      `SELECT u.id, u.login FROM users u JOIN org_members m ON m.user_id = u.id
       WHERE m.org_id = $1 AND lower(u.login) = lower($2)`,
      [orgId, login],
    );

  /** The owner's most specific rule for this peer, falling back to the org default, then to deny. */
  const policyFor = async (ownerId: number, orgId: number, peerId: number) =>
    (await one<{
      qa: boolean;
      delegation: Delegation;
      control: Delegation;
      control_projects: Array<string>;
      hide_globs: Array<string>;
    }>(
      `SELECT qa, delegation, control, control_projects, hide_globs FROM policies
       WHERE owner_id = $1 AND org_id = $2 AND (peer_id = $3 OR peer_id IS NULL)
       ORDER BY peer_id NULLS LAST LIMIT 1`,
      [ownerId, orgId, peerId],
    )) ?? {
      qa: false,
      delegation: "deny" as const,
      control: "deny" as const,
      control_projects: [],
      hide_globs: [],
    };

  const setStatus = (
    id: string,
    status: string,
    extra: { result?: string; branch?: string } = {},
  ) =>
    db.query(
      `UPDATE tasks SET status = $2, result = COALESCE($3, result), branch = COALESCE($4, branch),
         updated_at = now() WHERE id = $1`,
      [id, status, extra.result ?? null, extra.branch ?? null],
    );

  const runPayload = (task: TaskRow, hideGlobs: ReadonlyArray<string>) => ({
    taskId: task.id,
    kind: task.kind,
    project: task.project,
    prompt: task.prompt,
    session: task.session,
    hideGlobs,
  });

  return {
    /** Asks a teammate's server for a code linking the asker's server there, at most approval-required. */
    async requestLink(me: User, orgId: number, body: { to?: string }) {
      if (!body.to) return fail(400, "to required");
      const target = await userByLogin(orgId, body.to);
      if (target === undefined) return fail(404, "recipient is not in this org");
      if (target.id === me.id) return fail(400, "cannot link to yourself");
      if ((await policyFor(target.id, orgId, me.id)).delegation === "deny")
        return fail(403, "recipient does not accept teammates' agents");
      if (!relay.isOnline(target.id)) return fail(409, "recipient is offline");
      const requestId = NodeCrypto.randomUUID();
      const answer = await new Promise<LinkAnswer | undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), deps.linkTimeoutMs ?? 20_000);
        linkRequests.set(requestId, {
          to: target.id,
          answer: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
        relay.ephemeral(target.id, "link.request", { requestId, from: me.login });
      });
      linkRequests.delete(requestId);
      if (answer === undefined) return fail(504, "recipient's server did not answer");
      return "error" in answer ? fail(403, answer.error) : json(200, answer);
    },

    answerLink(me: User, requestId: string, body: Record<string, any>) {
      const request = linkRequests.get(requestId);
      if (request === undefined || request.to !== me.id) return fail(404, "no such link request");
      if (!isLinkAnswer(body)) return fail(400, "urls and code, or error, required");
      request.answer(
        "error" in body ? { error: body.error } : { urls: body.urls, code: body.code },
      );
      return json(200, { ok: true });
    },

    async putPolicy(
      me: User,
      orgId: number,
      body: {
        peer?: string;
        qa?: boolean;
        delegation?: string;
        control?: string;
        controlProjects?: Array<string>;
        hideGlobs?: Array<string>;
      },
    ) {
      const delegation = body.delegation ?? "deny";
      if (!DELEGATIONS.has(delegation)) return fail(400, "delegation must be deny, ask or auto");
      const control = body.control ?? "deny";
      if (!DELEGATIONS.has(control)) return fail(400, "control must be deny, ask or auto");
      const controlProjects = body.controlProjects ?? [];
      if (!controlProjects.every((project) => SLUG.test(project)))
        return fail(400, "controlProjects must be project names");
      // Control with no project to act in would grant nothing, so it is refused as a mistake.
      if (control !== "deny" && controlProjects.length === 0)
        return fail(400, "control needs at least one project");
      let peerId: number | null = null;
      if (body.peer !== undefined) {
        const peer = await userByLogin(orgId, body.peer);
        if (peer === undefined) return fail(404, "peer is not in this org");
        peerId = peer.id;
      }
      await db.query(
        `INSERT INTO policies (owner_id, org_id, peer_id, qa, delegation, control, control_projects, hide_globs)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], COALESCE($8::text[], ARRAY['**/.env*', '**/*.pem', '**/*.key']))
         ON CONFLICT (owner_id, org_id, COALESCE(peer_id, 0))
         DO UPDATE SET qa = EXCLUDED.qa, delegation = EXCLUDED.delegation, control = EXCLUDED.control,
           control_projects = EXCLUDED.control_projects, hide_globs = EXCLUDED.hide_globs`,
        [
          me.id,
          orgId,
          peerId,
          body.qa ?? false,
          delegation,
          control,
          controlProjects,
          body.hideGlobs ?? null,
        ],
      );
      return json(200, { ok: true });
    },

    async create(
      me: User,
      orgId: number,
      body: { to?: string; kind?: string; prompt?: string; project?: string; session?: string },
    ) {
      if (body.kind !== "qa" && body.kind !== "delegate" && body.kind !== "control")
        return fail(400, "kind must be qa, delegate or control");
      if (!body.prompt || body.prompt.length > MAX_PROMPT)
        return fail(400, "prompt required (max 32 KB)");
      if (!body.to) return fail(400, "to required");
      const target = await userByLogin(orgId, body.to);
      if (target === undefined) return fail(404, "recipient is not in this org");
      if (target.id === me.id) return fail(400, "cannot send a task to yourself");

      const policy = await policyFor(target.id, orgId, me.id);
      if (body.kind === "qa" && !policy.qa) return fail(403, "recipient does not allow Q&A");
      if (body.kind === "delegate" && policy.delegation === "deny") {
        return fail(403, "recipient does not accept delegated tasks");
      }
      if (body.kind === "control") {
        if (policy.control === "deny") return fail(403, "recipient does not allow control");
        // Control is bound to a project the owner named: nothing else of theirs is in reach.
        if (!body.project || !policy.control_projects.includes(body.project))
          return fail(403, "recipient does not allow control of this project");
      }
      const needsApproval =
        (body.kind === "delegate" && policy.delegation === "ask") ||
        (body.kind === "control" && policy.control === "ask");
      const session = body.session !== undefined && UUID.test(body.session) ? body.session : null;
      const task = (await one<TaskRow>(
        `INSERT INTO tasks (org_id, project, kind, from_user, to_user, prompt, status, session)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $3 = 'control' THEN COALESCE($8::uuid, gen_random_uuid()) END)
         RETURNING *`,
        [
          orgId,
          body.project ?? null,
          body.kind,
          me.id,
          target.id,
          body.prompt,
          needsApproval ? "offered" : "accepted",
          session,
        ],
      ))!;
      await relay.publish(target.id, needsApproval ? "task.offered" : "task.run", {
        ...runPayload(task, policy.hide_globs),
        from: me.login,
      });
      return json(200, publicTask(task));
    },

    async respond(me: User, taskId: string, accept: boolean) {
      const task = await one<TaskRow>("SELECT * FROM tasks WHERE id = $1", [taskId]);
      if (task === undefined || task.to_user !== me.id) return fail(404, "task not found");
      if (task.status !== "offered") return fail(409, `task is ${task.status}`);
      const status = accept ? "accepted" : "refused";
      await setStatus(taskId, status);
      await relay.publish(task.from_user, "task.update", { taskId, status });
      if (accept) {
        const policy = await policyFor(me.id, task.org_id, task.from_user);
        await relay.publish(me.id, "task.run", { ...runPayload(task, policy.hide_globs) });
      }
      return json(200, { id: taskId, status });
    },

    /** Either side may stop a task that has not finished; the executing node kills its agent. */
    async cancel(me: User, taskId: string) {
      const task = await one<TaskRow>("SELECT * FROM tasks WHERE id = $1", [taskId]);
      if (task === undefined || (task.to_user !== me.id && task.from_user !== me.id)) {
        return fail(404, "task not found");
      }
      if (!["offered", "accepted", "running"].includes(task.status))
        return fail(409, `task is ${task.status}`);
      await setStatus(taskId, "cancelled");
      await relay.publish(task.to_user, "task.cancel", { taskId });
      await relay.publish(task.from_user, "task.update", { taskId, status: "cancelled" });
      return json(200, { id: taskId, status: "cancelled" });
    },

    /** This user's side of the record: what they sent and what ran for them or on their machine. */
    async history(me: User, orgId: number) {
      const rows = (
        await db.query<TaskRow & { from_login: string; to_login: string; created_at: Date }>(
          `SELECT t.*, f.login AS from_login, r.login AS to_login FROM tasks t
           JOIN users f ON f.id = t.from_user JOIN users r ON r.id = t.to_user
           WHERE t.org_id = $1 AND (t.from_user = $2 OR t.to_user = $2)
           ORDER BY t.created_at DESC LIMIT 50`,
          [orgId, me.id],
        )
      ).rows;
      return json(200, {
        tasks: rows.map((t) => ({
          ...publicTask(t),
          from: t.from_login,
          to: t.to_login,
          prompt: t.prompt,
          createdAt: new Date(t.created_at).toISOString(),
        })),
      });
    },

    /** The rules this user set, so a client can show and edit them. */
    async policies(me: User, orgId: number) {
      const rows = (
        await db.query<{
          peer: string | null;
          qa: boolean;
          delegation: Delegation;
          control: Delegation;
          control_projects: Array<string>;
        }>(
          `SELECT u.login AS peer, p.qa, p.delegation, p.control, p.control_projects
           FROM policies p LEFT JOIN users u ON u.id = p.peer_id
           WHERE p.owner_id = $1 AND p.org_id = $2 ORDER BY u.login NULLS FIRST`,
          [me.id, orgId],
        )
      ).rows;
      return json(200, {
        policies: rows.map((p) => ({
          peer: p.peer,
          qa: p.qa,
          delegation: p.delegation,
          control: p.control,
          controlProjects: p.control_projects,
        })),
      });
    },

    /** From the executing node: streamed chunks are relayed live, status changes are durable. */
    async progress(
      me: User,
      taskId: string,
      body: { chunk?: string; status?: string; result?: string; branch?: string },
    ) {
      const task = await one<TaskRow>("SELECT * FROM tasks WHERE id = $1", [taskId]);
      if (task === undefined || task.to_user !== me.id) return fail(404, "task not found");
      if (!["accepted", "running"].includes(task.status))
        return fail(409, `task is ${task.status}`);
      if (body.chunk !== undefined)
        relay.ephemeral(task.from_user, "task.chunk", { taskId, chunk: body.chunk });
      if (body.status !== undefined) {
        if (!["running", "done", "failed"].includes(body.status))
          return fail(400, "invalid status");
        await setStatus(taskId, body.status, {
          ...(body.result === undefined ? {} : { result: body.result }),
          ...(body.branch === undefined ? {} : { branch: body.branch }),
        });
        await relay.publish(task.from_user, "task.update", {
          taskId,
          status: body.status,
          result: body.result ?? null,
          branch: body.branch ?? null,
        });
      }
      return json(200, { ok: true });
    },

    /** Offers still waiting for this user's answer, so a node can show them after a restart. */
    async pending(me: User) {
      const rows = (
        await db.query<{
          id: string;
          from: string;
          kind: string;
          project: string | null;
          prompt: string;
        }>(
          `SELECT t.id, u.login AS "from", t.kind, t.project, t.prompt FROM tasks t
           JOIN users u ON u.id = t.from_user
           WHERE t.to_user = $1 AND t.status = 'offered' ORDER BY t.created_at`,
          [me.id],
        )
      ).rows;
      return json(200, {
        offers: rows.map((r) => ({
          taskId: r.id,
          from: r.from,
          kind: r.kind,
          project: r.project,
          prompt: r.prompt,
        })),
      });
    },

    async get(me: User, taskId: string) {
      const task = await one<TaskRow>("SELECT * FROM tasks WHERE id = $1", [taskId]);
      if (task === undefined || (task.to_user !== me.id && task.from_user !== me.id)) {
        return fail(404, "task not found");
      }
      return json(200, publicTask(task));
    },
  };
}
