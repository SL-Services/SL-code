import * as NodeCrypto from "node:crypto";

import type { Db } from "./db.ts";
import type { Relay } from "./relay.ts";
import { fail, json } from "./links.ts";

interface ChangeRequestEvent {
  readonly number: number;
  readonly headSha: string;
  readonly title: string;
  readonly repository: string;
  readonly host: string;
  readonly author: string;
}

interface Hook {
  key: string;
  provider: "github" | "gitlab";
  secret: string;
  reviewer_id: number | null;
  auto_approve: boolean;
  project: string;
  org_id: number;
}

const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && NodeCrypto.timingSafeEqual(left, right);
};

const GITHUB_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

/** The change request a GitHub delivery asks us to review, or null when it is not one. */
export function parseGithubEvent(event: string | null, body: any): ChangeRequestEvent | null {
  const pr = body?.pull_request;
  if (event !== "pull_request" || !GITHUB_ACTIONS.has(body?.action) || pr === undefined)
    return null;
  if (pr.draft === true || !pr.head?.sha || !body.repository?.full_name) return null;
  return {
    number: body.number,
    headSha: pr.head.sha,
    title: String(pr.title ?? ""),
    repository: body.repository.full_name,
    host: new URL(pr.html_url).host,
    author: String(pr.user?.login ?? ""),
  };
}

/** GitLab sends `update` for every edit; only one carrying `oldrev` brought new commits. */
export function parseGitlabEvent(body: any): ChangeRequestEvent | null {
  const mr = body?.object_attributes;
  if (body?.object_kind !== "merge_request" || mr === undefined) return null;
  const relevant =
    mr.action === "open" || mr.action === "reopen" || (mr.action === "update" && mr.oldrev);
  if (!relevant || mr.draft === true || mr.work_in_progress === true || !mr.last_commit?.id)
    return null;
  return {
    number: mr.iid,
    headSha: mr.last_commit.id,
    title: String(mr.title ?? ""),
    repository: body.project.path_with_namespace,
    host: new URL(body.project.web_url).host,
    author: String(body.user?.username ?? ""),
  };
}

/** Turns forge deliveries into review requests for a member's local agent. */
export function createWebhooks(deps: { readonly db: Db; readonly relay: Relay }) {
  const { db, relay } = deps;

  return async function handle(key: string, req: Request): Promise<Response> {
    const hook = (
      await db.query<Hook>(
        `SELECT h.key, h.provider, h.secret, h.reviewer_id, h.auto_approve, p.name AS project, p.org_id
         FROM review_hooks h JOIN projects p ON p.id = h.project_id WHERE h.key = $1`,
        [key],
      )
    ).rows[0];
    // The same answer for a missing hook and a bad signature, so keys cannot be probed.
    if (hook === undefined) return fail(401, "invalid signature");

    const raw = await req.text();
    const authentic =
      hook.provider === "github"
        ? safeEqual(
            req.headers.get("x-hub-signature-256") ?? "",
            `sha256=${NodeCrypto.createHmac("sha256", hook.secret).update(raw).digest("hex")}`,
          )
        : safeEqual(req.headers.get("x-gitlab-token") ?? "", hook.secret);
    if (!authentic) return fail(401, "invalid signature");

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail(400, "invalid JSON");
    }
    const event =
      hook.provider === "github"
        ? parseGithubEvent(req.headers.get("x-github-event"), body)
        : parseGitlabEvent(body);
    if (event === null) return json(200, { ignored: "not a reviewable change request event" });

    const reviewerId =
      hook.reviewer_id ??
      (
        await db.query<{ id: number }>(
          `SELECT u.id FROM users u JOIN org_members m ON m.user_id = u.id
           WHERE m.org_id = $1 AND lower(u.login) = lower($2)`,
          [hook.org_id, event.author],
        )
      ).rows[0]?.id;
    if (reviewerId === undefined) return json(200, { ignored: "no reviewer available" });

    const run = (
      await db.query<{ id: string }>(
        `INSERT INTO review_runs (hook_key, number, head_sha) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING RETURNING id`,
        [hook.key, event.number, event.headSha],
      )
    ).rows[0];
    if (run === undefined) return json(200, { ignored: "already reviewed" });

    await relay.publish(reviewerId, "review.request", {
      runId: run.id,
      project: hook.project,
      host: event.host,
      repository: event.repository,
      number: event.number,
      title: event.title,
      autoApprove: hook.auto_approve,
    });
    return json(200, { queued: run.id });
  };
}
