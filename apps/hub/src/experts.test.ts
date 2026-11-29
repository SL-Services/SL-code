import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { migrate, type Db } from "./db.ts";
import { rankExperts } from "./experts.ts";
import type { GithubApi } from "./github.ts";
import { createHub } from "./hub.ts";
import { createRelay } from "./relay.ts";

const forge: GithubApi = {
  user: async (token) =>
    token === "ada-token"
      ? { id: 1, login: "ada", name: null }
      : token === "bob-token"
        ? { id: 2, login: "bob", name: null }
        : null,
  membership: async () => "admin",
  orgMembers: async () => [
    { id: 1, login: "ada", role: "admin" },
    { id: 2, login: "bob", role: "member" },
  ],
};

describe("rankExperts", () => {
  const members = [
    { userId: 1, login: "ada", dirs: { "apps/web": 40, "apps/web/src": 10 }, domains: [] },
    {
      userId: 2,
      login: "bob",
      dirs: { "apps/web": 5, "apps/server": 90 },
      domains: ["apps/server/billing"],
    },
    { userId: 3, login: "eve", dirs: {}, domains: [] },
  ];

  it("ranks by commits in the path's directories, deeper ones counting double", () => {
    expect(rankExperts(members, "apps/web/src/a.ts").map((m) => m.login)).toEqual(["ada", "bob"]);
    expect(rankExperts(members, "apps/server/x.ts").map((m) => m.login)).toEqual(["bob"]);
  });

  it("puts a declared domain first and drops people with no signal", () => {
    const ranked = rankExperts(members, "apps/server/billing/invoice.ts");
    expect(ranked[0]).toMatchObject({ login: "bob", declared: true });
    expect(rankExperts(members, "docs/readme.md")).toEqual([]);
  });
});

describe("expertise API", () => {
  let call: (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ) => Promise<{ status: number; body: any }>;
  let ada: string;
  let bob: string;

  beforeEach(async () => {
    const pg = new PGlite();
    const db: Db = {
      query: (sql, params) => pg.query(sql, params ? [...params] : undefined) as never,
      exec: (sql) => pg.exec(sql),
    };
    await migrate(db);
    const { handle } = createHub({ db, github: forge, relay: createRelay(db) });
    call = async (method, path, token, body) => {
      const res = await handle(
        new Request(`http://hub${path}`, {
          method,
          headers: token === "" ? {} : { authorization: `Bearer ${token}` },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return { status: res.status, body: await res.json() };
    };
    ada = (await call("POST", "/v1/auth/github", "", { token: "ada-token" })).body.token;
    await call("POST", "/v1/orgs", ada, { githubLogin: "acme", githubToken: "ada-token" });
    bob = (await call("POST", "/v1/auth/github", "", { token: "bob-token" })).body.token;
    await call("POST", "/v1/orgs/acme/projects", ada, { name: "web" });
  });

  it("stores each member's report, replaces it on the next one, and ranks for a path", async () => {
    await call("PUT", "/v1/orgs/acme/projects/web/expertise", ada, { dirs: { "apps/web": 30 } });
    await call("PUT", "/v1/orgs/acme/projects/web/expertise", bob, {
      dirs: { "apps/web": 5 },
      domains: ["apps/web/auth"],
    });
    const ask = (path: string) =>
      call("GET", `/v1/orgs/acme/projects/web/experts?path=${path}`, ada);

    expect((await ask("apps/web/src/a.ts")).body.experts.map((e: any) => e.login)).toEqual([
      "ada",
      "bob",
    ]);
    expect((await ask("apps/web/auth/login.ts")).body.experts[0]).toMatchObject({
      login: "bob",
      declared: true,
    });

    await call("PUT", "/v1/orgs/acme/projects/web/expertise", ada, { dirs: { "apps/api": 9 } });
    expect((await ask("apps/web/src/a.ts")).body.experts.map((e: any) => e.login)).toEqual(["bob"]);
  });

  it("validates input and membership", async () => {
    expect((await call("GET", "/v1/orgs/acme/projects/web/experts", ada)).status).toBe(400);
    expect((await call("GET", "/v1/orgs/acme/projects/nope/experts?path=a", ada)).status).toBe(404);
    expect(
      (await call("PUT", "/v1/orgs/acme/projects/web/expertise", "bad", { dirs: {} })).status,
    ).toBe(401);
  });
});
