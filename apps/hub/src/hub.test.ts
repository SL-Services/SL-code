import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { migrate, type Db } from "./db.ts";
import type { GithubApi, GithubOrgMember } from "./github.ts";
import { createHub } from "./hub.ts";
import { createRelay } from "./relay.ts";

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Review PRs\n---\nBody`;

let members: Array<GithubOrgMember>;
const github: GithubApi = {
  user: async (token) =>
    token === "ada-token"
      ? { id: 1, login: "ada", name: "Ada" }
      : token === "bob-token"
        ? { id: 2, login: "bob", name: null }
        : null,
  membership: async (token, org) =>
    org !== "acme"
      ? null
      : token === "ada-token"
        ? "admin"
        : token === "bob-token"
          ? "member"
          : null,
  orgMembers: async () => members,
};

let call: (
  method: string,
  path: string,
  opts?: { token?: string; body?: unknown; raw?: string },
) => Promise<{ status: number; body: any }>;
let sessionFor: (ghToken: string) => Promise<string>;
let relayRef: ReturnType<typeof createRelay>;
let userId: (login: string) => Promise<number>;

beforeEach(async () => {
  members = [
    { id: 1, login: "ada", role: "admin" },
    { id: 2, login: "bob", role: "member" },
  ];
  const pg = new PGlite();
  const db: Db = {
    query: (sql, params) => pg.query(sql, params ? [...params] : undefined) as never,
    exec: (sql) => pg.exec(sql),
  };
  await migrate(db);
  const relay = createRelay(db);
  relayRef = relay;
  userId = async (login) =>
    (await db.query<{ id: number }>("SELECT id FROM users WHERE login = $1", [login])).rows[0]!.id;
  const { handle } = createHub({ db, github, relay, linkTimeoutMs: 100 });
  call = async (method, path, opts = {}) => {
    const res = await handle(
      new Request(`http://hub${path}`, {
        method,
        headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
        ...(opts.raw !== undefined
          ? { body: opts.raw }
          : opts.body !== undefined
            ? { body: JSON.stringify(opts.body) }
            : {}),
      }),
    );
    return { status: res.status, body: await res.json() };
  };
  sessionFor = async (ghToken) =>
    (await call("POST", "/v1/auth/github", { body: { token: ghToken } })).body.token;
});

describe("hub", () => {
  it("rejects bad GitHub tokens and unauthenticated calls", async () => {
    expect((await call("POST", "/v1/auth/github", { body: { token: "nope" } })).status).toBe(401);
    expect((await call("GET", "/v1/orgs/acme/members")).status).toBe(401);
  });

  it("links an org as admin, mirrors members, and drops departed ones on sync", async () => {
    const ada = await sessionFor("ada-token");
    const linked = await call("POST", "/v1/orgs", {
      token: ada,
      body: { githubLogin: "acme", githubToken: "ada-token" },
    });
    expect(linked.body).toEqual({ org: "acme", members: 2 });
    const list = await call("GET", "/v1/orgs/acme/members", { token: ada });
    expect(list.body.members.map((m: any) => [m.login, m.role])).toEqual([
      ["ada", "admin"],
      ["bob", "member"],
    ]);

    members = [{ id: 1, login: "ada", role: "admin" }];
    await call("POST", "/v1/orgs/acme/sync", { token: ada, body: { githubToken: "ada-token" } });
    const bob = await sessionFor("bob-token");
    expect((await call("GET", "/v1/orgs/acme/members", { token: bob })).status).toBe(403);
  });

  it("signs in with the GitHub account and its status in the org", async () => {
    const signIn = (token: string, org: string) =>
      call("POST", "/v1/auth/github", { body: { token, org } });

    // A member cannot be first: a GitHub admin of the org adds it by signing in.
    expect((await signIn("bob-token", "acme")).status).toBe(403);
    const ada = await signIn("ada-token", "acme");
    expect(ada.status).toBe(200);
    expect(ada.body.login).toBe("ada");
    expect((await signIn("ada-token", "other")).status).toBe(403);

    // Members join on their own, without an admin resync.
    const bob = (await signIn("bob-token", "acme")).body.token;
    const list = await call("GET", "/v1/orgs/acme/members", { token: bob });
    expect(list.body.members.map((m: any) => [m.login, m.role, m.self])).toEqual([
      ["ada", "admin", false],
      ["bob", "member", true],
    ]);
  });

  it("only an org admin can link a new org", async () => {
    const bob = await sessionFor("bob-token");
    const res = await call("POST", "/v1/orgs", {
      token: bob,
      body: { githubLogin: "acme", githubToken: "bob-token" },
    });
    expect(res.status).toBe(403);
  });

  it("publishes org skills (admin) and project skills (member), versioned and validated", async () => {
    const ada = await sessionFor("ada-token");
    await call("POST", "/v1/orgs", {
      token: ada,
      body: { githubLogin: "acme", githubToken: "ada-token" },
    });
    const bob = await sessionFor("bob-token");

    expect(
      (await call("PUT", "/v1/orgs/acme/skills/review", { token: bob, raw: SKILL("review") }))
        .status,
    ).toBe(403);
    expect(
      (await call("PUT", "/v1/orgs/acme/skills/review", { token: ada, raw: "no frontmatter" }))
        .status,
    ).toBe(400);
    expect(
      (await call("PUT", "/v1/orgs/acme/skills/review", { token: ada, raw: SKILL("other") }))
        .status,
    ).toBe(400);
    expect(
      (await call("PUT", "/v1/orgs/acme/skills/review", { token: ada, raw: SKILL("review") })).body
        .version,
    ).toBe(1);
    expect(
      (await call("PUT", "/v1/orgs/acme/skills/review", { token: ada, raw: SKILL("review") })).body
        .version,
    ).toBe(2);

    await call("POST", "/v1/orgs/acme/projects", { token: bob, body: { name: "web" } });
    expect(
      (
        await call("PUT", "/v1/orgs/acme/projects/web/skills/deploy", {
          token: bob,
          raw: SKILL("deploy"),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("PUT", "/v1/orgs/acme/projects/nope/skills/deploy", {
          token: bob,
          raw: SKILL("deploy"),
        })
      ).status,
    ).toBe(404);

    const orgOnly = await call("GET", "/v1/orgs/acme/skills", { token: bob });
    expect(orgOnly.body.skills.map((s: any) => s.name)).toEqual(["review"]);
    const withProject = await call("GET", "/v1/orgs/acme/skills?project=web", { token: bob });
    expect(withProject.body.skills.map((s: any) => [s.name, s.project])).toEqual([
      ["review", null],
      ["deploy", "web"],
    ]);
  });
});

describe("links and relay", () => {
  const fakeSocket = () => {
    const frames: Array<{ id: number | null; event: string; payload: any }> = [];
    return { frames, send: (text: string) => frames.push(JSON.parse(text)) };
  };

  async function setup() {
    const ada = await sessionFor("ada-token");
    await call("POST", "/v1/orgs", {
      token: ada,
      body: { githubLogin: "acme", githubToken: "ada-token" },
    });
    const bob = await sessionFor("bob-token");
    return { ada, bob };
  }

  it("hands an online teammate's link code to the asker, never keeping it", async () => {
    const { ada, bob } = await setup();
    const ask = () => call("POST", "/v1/orgs/acme/links", { token: ada, body: { to: "bob" } });
    expect((await ask()).status).toBe(403);
    await call("PUT", "/v1/orgs/acme/policy", { token: bob, body: { delegation: "ask" } });
    expect((await ask()).status).toBe(409);

    // Bob's server answers the request it receives with a code it minted.
    const offer = { urls: ["http://bob.tail:3773"], code: "LINK-CODE" };
    const requests: Array<any> = [];
    await relayRef.attach(await userId("bob"), {
      send: (text) => {
        const frame = JSON.parse(text);
        requests.push(frame);
        void call("POST", `/v1/links/${frame.payload.requestId}`, { token: ada, body: offer })
          .then((stolen) => expect(stolen.status).toBe(404))
          .then(() =>
            call("POST", `/v1/links/${frame.payload.requestId}`, { token: bob, body: offer }),
          );
      },
    });
    const linked = await ask();
    expect(linked.body).toEqual(offer);
    expect(requests).toMatchObject([{ id: null, event: "link.request", payload: { from: "ada" } }]);
    expect((await call("POST", "/v1/orgs/acme/links", { token: ada, body: {} })).status).toBe(400);
  });

  it("says why a teammate's server refused or did not answer a link", async () => {
    const { ada, bob } = await setup();
    await call("PUT", "/v1/orgs/acme/policy", { token: bob, body: { delegation: "auto" } });
    const ask = () => call("POST", "/v1/orgs/acme/links", { token: ada, body: { to: "bob" } });
    const silent = { send: () => {} };
    await relayRef.attach(await userId("bob"), silent);
    expect((await ask()).status).toBe(504);
    relayRef.detach(await userId("bob"), silent);

    await relayRef.attach(await userId("bob"), {
      send: (text) =>
        void call("POST", `/v1/links/${JSON.parse(text).payload.requestId}`, {
          token: bob,
          body: { error: "Linked environments is off on this machine." },
        }),
    });
    expect((await ask()).body).toEqual({ error: "Linked environments is off on this machine." });
  });

  it("lets one teammate link under a rule more specific than the default", async () => {
    const { ada, bob } = await setup();
    const ask = () => call("POST", "/v1/orgs/acme/links", { token: ada, body: { to: "bob" } });
    await call("PUT", "/v1/orgs/acme/policy", { token: bob, body: { delegation: "auto" } });
    await call("PUT", "/v1/orgs/acme/policy", {
      token: bob,
      body: { peer: "ada", delegation: "deny" },
    });
    expect((await ask()).status).toBe(403);
    await call("PUT", "/v1/orgs/acme/policy", {
      token: bob,
      body: { peer: "ada", delegation: "ask" },
    });
    // Past the rule, the request only waits for Bob's server, which is offline here.
    expect((await ask()).status).toBe(409);
    expect((await call("GET", "/v1/orgs/acme/policy", { token: bob })).body.policies).toEqual([
      { peer: null, delegation: "auto" },
      { peer: "ada", delegation: "ask" },
    ]);
    expect(
      (await call("PUT", "/v1/orgs/acme/policy", { token: bob, body: { delegation: "maybe" } }))
        .status,
    ).toBe(400);
  });

  it("queues for an offline node, replays until acked, and shows presence", async () => {
    const { ada } = await setup();
    const members = async () =>
      (await call("GET", "/v1/orgs/acme/members", { token: ada })).body.members;
    expect((await members()).find((m: any) => m.login === "bob").online).toBe(false);

    const bobId = await userId("bob");
    await relayRef.publish(bobId, "review.request", { number: 1 });
    const first = fakeSocket();
    await relayRef.attach(bobId, first);
    expect((await members()).find((m: any) => m.login === "bob").online).toBe(true);
    expect(first.frames.map((f) => f.event)).toEqual(["review.request"]);

    const second = fakeSocket();
    relayRef.detach(bobId, first);
    await relayRef.attach(bobId, second);
    expect(second.frames).toHaveLength(1);

    await relayRef.ack(bobId, second.frames[0]!.id!);
    const third = fakeSocket();
    await relayRef.attach(bobId, third);
    expect(third.frames).toHaveLength(0);
  });
});
