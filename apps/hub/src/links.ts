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

/** Linking teammates' servers: each owner's rule for who may link, and the code handshake. */
export function createLinks(deps: {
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
  const delegationFor = async (ownerId: number, orgId: number, peerId: number) =>
    (
      await one<{ delegation: Delegation }>(
        `SELECT delegation FROM policies
         WHERE owner_id = $1 AND org_id = $2 AND (peer_id = $3 OR peer_id IS NULL)
         ORDER BY peer_id NULLS LAST LIMIT 1`,
        [ownerId, orgId, peerId],
      )
    )?.delegation ?? "deny";

  return {
    /** Asks a teammate's server for a code linking the asker's server there, at most approval-required. */
    async requestLink(me: User, orgId: number, body: { to?: string }) {
      if (!body.to) return fail(400, "to required");
      const target = await userByLogin(orgId, body.to);
      if (target === undefined) return fail(404, "recipient is not in this org");
      if (target.id === me.id) return fail(400, "cannot link to yourself");
      if ((await delegationFor(target.id, orgId, me.id)) === "deny")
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

    async putPolicy(me: User, orgId: number, body: { peer?: string; delegation?: string }) {
      const delegation = body.delegation ?? "deny";
      if (!DELEGATIONS.has(delegation)) return fail(400, "delegation must be deny, ask or auto");
      let peerId: number | null = null;
      if (body.peer !== undefined) {
        const peer = await userByLogin(orgId, body.peer);
        if (peer === undefined) return fail(404, "peer is not in this org");
        peerId = peer.id;
      }
      await db.query(
        `INSERT INTO policies (owner_id, org_id, peer_id, delegation) VALUES ($1, $2, $3, $4)
         ON CONFLICT (owner_id, org_id, COALESCE(peer_id, 0))
         DO UPDATE SET delegation = EXCLUDED.delegation`,
        [me.id, orgId, peerId, delegation],
      );
      return json(200, { ok: true });
    },

    /** The rules this user set, so a client can show and edit them. */
    async policies(me: User, orgId: number) {
      const rows = (
        await db.query<{ peer: string | null; delegation: Delegation }>(
          `SELECT u.login AS peer, p.delegation
           FROM policies p LEFT JOIN users u ON u.id = p.peer_id
           WHERE p.owner_id = $1 AND p.org_id = $2 ORDER BY u.login NULLS FIRST`,
          [me.id, orgId],
        )
      ).rows;
      return json(200, { policies: rows });
    },
  };
}
