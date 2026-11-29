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
const MAX_PROMPT = 32 * 1024;

interface TaskRow {
  id: string;
  org_id: number;
  project: string | null;
  kind: "qa" | "delegate";
  from_user: number;
  to_user: number;
  prompt: string;
  status: string;
  result: string | null;
  branch: string | null;
}

const publicTask = (t: TaskRow) => ({
  id: t.id,
  kind: t.kind,
  project: t.project,
  status: t.status,
  result: t.result,
  branch: t.branch,
});

/** Delegation and Q&A between members: policy checks, the HITL handshake, and relaying. */
export function createTasks(deps: { readonly db: Db; readonly relay: Relay }) {
  const { db, relay } = deps;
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
    (await one<{ qa: boolean; delegation: Delegation; hide_globs: Array<string> }>(
      `SELECT qa, delegation, hide_globs FROM policies
       WHERE owner_id = $1 AND org_id = $2 AND (peer_id = $3 OR peer_id IS NULL)
       ORDER BY peer_id NULLS LAST LIMIT 1`,
      [ownerId, orgId, peerId],
    )) ?? { qa: false, delegation: "deny" as const, hide_globs: [] };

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
    hideGlobs,
  });

  return {
    async putPolicy(
      me: User,
      orgId: number,
      body: { peer?: string; qa?: boolean; delegation?: string; hideGlobs?: Array<string> },
    ) {
      const delegation = body.delegation ?? "deny";
      if (!DELEGATIONS.has(delegation)) return fail(400, "delegation must be deny, ask or auto");
      let peerId: number | null = null;
      if (body.peer !== undefined) {
        const peer = await userByLogin(orgId, body.peer);
        if (peer === undefined) return fail(404, "peer is not in this org");
        peerId = peer.id;
      }
      await db.query(
        `INSERT INTO policies (owner_id, org_id, peer_id, qa, delegation, hide_globs)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::text[], ARRAY['**/.env*', '**/*.pem', '**/*.key']))
         ON CONFLICT (owner_id, org_id, COALESCE(peer_id, 0))
         DO UPDATE SET qa = EXCLUDED.qa, delegation = EXCLUDED.delegation, hide_globs = EXCLUDED.hide_globs`,
        [me.id, orgId, peerId, body.qa ?? false, delegation, body.hideGlobs ?? null],
      );
      return json(200, { ok: true });
    },

    async create(
      me: User,
      orgId: number,
      body: { to?: string; kind?: string; prompt?: string; project?: string },
    ) {
      if (body.kind !== "qa" && body.kind !== "delegate")
        return fail(400, "kind must be qa or delegate");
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
      const needsApproval = body.kind === "delegate" && policy.delegation === "ask";
      const task = (await one<TaskRow>(
        `INSERT INTO tasks (org_id, project, kind, from_user, to_user, prompt, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          orgId,
          body.project ?? null,
          body.kind,
          me.id,
          target.id,
          body.prompt,
          needsApproval ? "offered" : "accepted",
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
        await db.query<{ id: string; from: string; project: string | null; prompt: string }>(
          `SELECT t.id, u.login AS "from", t.project, t.prompt FROM tasks t
           JOIN users u ON u.id = t.from_user
           WHERE t.to_user = $1 AND t.status = 'offered' ORDER BY t.created_at`,
          [me.id],
        )
      ).rows;
      return json(200, {
        offers: rows.map((r) => ({
          taskId: r.id,
          from: r.from,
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
