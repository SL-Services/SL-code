import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { migrate, type Db } from "./db.ts";
import type { GithubApi, GithubOrgMember } from "./github.ts";
import { createHub } from "./hub.ts";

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
  const handle = createHub({ db, github });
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
