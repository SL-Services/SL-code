import * as NodeCrypto from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { migrate, type Db } from "./db.ts";
import type { GithubApi } from "./github.ts";
import { createHub } from "./hub.ts";
import { createRelay } from "./relay.ts";
import { parseGithubEvent, parseGitlabEvent } from "./webhooks.ts";

const forge: GithubApi = {
  user: async (token) => (token === "ada-token" ? { id: 1, login: "ada", name: null } : null),
  membership: async () => "admin",
  orgMembers: async () => [
    { id: 1, login: "ada", role: "admin" },
    { id: 2, login: "bob", role: "member" },
  ],
};

const githubPr = (over: Record<string, unknown> = {}, sha = "sha-1") => ({
  action: "opened",
  number: 7,
  repository: { full_name: "acme/web" },
  pull_request: {
    title: "Add feature",
    draft: false,
    html_url: "https://github.com/acme/web/pull/7",
    head: { sha },
    user: { login: "ada" },
  },
  ...over,
});

const gitlabMr = (action: string, extra: Record<string, unknown> = {}) => ({
  object_kind: "merge_request",
  user: { username: "ada" },
  project: { path_with_namespace: "acme/web", web_url: "https://gitlab.example.com/acme/web" },
  object_attributes: { iid: 3, action, title: "MR", last_commit: { id: "g-sha" }, ...extra },
});

interface Frame {
  event: string;
  payload: any;
}

let handle: (req: Request) => Promise<Response>;
let relay: ReturnType<typeof createRelay>;
let userId: (login: string) => Promise<number>;
let admin: string;
let configure: (project: string, body: unknown) => Promise<{ url: string; secret: string }>;

beforeEach(async () => {
  const pg = new PGlite();
  const db: Db = {
    query: (sql, params) => pg.query(sql, params ? [...params] : undefined) as never,
    exec: (sql) => pg.exec(sql),
  };
  await migrate(db);
  relay = createRelay(db);
  handle = createHub({ db, github: forge, relay }).handle;
  userId = async (login) =>
    (await db.query<{ id: number }>("SELECT id FROM users WHERE login = $1", [login])).rows[0]!.id;

  const call = async (method: string, path: string, body: unknown) => {
    const res = await handle(
      new Request(`http://hub${path}`, {
        method,
        headers: { authorization: `Bearer ${admin}` },
        body: JSON.stringify(body),
      }),
    );
    return res.json() as Promise<any>;
  };
  const login = await handle(
    new Request("http://hub/v1/auth/github", {
      method: "POST",
      body: JSON.stringify({ token: "ada-token" }),
    }),
  );
  admin = ((await login.json()) as any).token;
  await call("POST", "/v1/orgs", { githubLogin: "acme", githubToken: "ada-token" });
  await call("POST", "/v1/orgs/acme/projects", { name: "web" });
  await call("POST", "/v1/orgs/acme/projects", { name: "api" });
  configure = (project, body) => call("PUT", `/v1/orgs/acme/projects/${project}/review`, body);
});

const deliver = (url: string, headers: Record<string, string>, body: unknown) =>
  handle(new Request(`http://hub${url}`, { method: "POST", headers, body: JSON.stringify(body) }));

const signed = (secret: string, body: unknown, event = "pull_request") => ({
  "x-github-event": event,
  "x-hub-signature-256": `sha256=${NodeCrypto.createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex")}`,
});

const listen = async (login: string) => {
  const frames: Array<Frame> = [];
  await relay.attach(await userId(login), { send: (text) => frames.push(JSON.parse(text)) });
  return frames;
};

describe("event parsing", () => {
  it("ignores drafts, other actions and other events", () => {
    expect(parseGithubEvent("pull_request", githubPr())).toMatchObject({
      number: 7,
      host: "github.com",
      author: "ada",
    });
    expect(parseGithubEvent("pull_request", githubPr({ action: "closed" }))).toBeNull();
    expect(parseGithubEvent("push", githubPr())).toBeNull();
    const draft = githubPr();
    draft.pull_request.draft = true;
    expect(parseGithubEvent("pull_request", draft)).toBeNull();
    expect(parseGitlabEvent(gitlabMr("open"))).toMatchObject({
      number: 3,
      host: "gitlab.example.com",
    });
    expect(parseGitlabEvent(gitlabMr("update"))).toBeNull();
    expect(parseGitlabEvent(gitlabMr("update", { oldrev: "abc" }))).not.toBeNull();
    expect(parseGitlabEvent(gitlabMr("merge"))).toBeNull();
  });
});

describe("review webhooks", () => {
  it("only admins configure a hook, and the hook needs a known project and provider", async () => {
    expect((await configure("nope", { provider: "github" })).url).toBeUndefined();
    expect((await configure("web", { provider: "svn" })).url).toBeUndefined();
    expect((await configure("web", { provider: "github", reviewer: "ghost" })).url).toBeUndefined();
    expect((await configure("web", { provider: "github", reviewer: "bob" })).url).toMatch(
      /^\/v1\/hooks\//,
    );
  });

  it("verifies the signature, queues one review per head commit, and routes to the reviewer", async () => {
    const hook = await configure("web", { provider: "github", reviewer: "bob", autoApprove: true });
    const bob = await listen("bob");
    const body = githubPr();

    expect((await deliver(hook.url, signed("wrong", body), body)).status).toBe(401);
    expect(
      (await deliver("/v1/hooks/00000000-0000-0000-0000-000000000000", signed("x", body), body))
        .status,
    ).toBe(401);
    expect(bob).toHaveLength(0);

    expect((await deliver(hook.url, signed(hook.secret, body), body)).status).toBe(200);
    expect(bob).toHaveLength(1);
    expect(bob[0]).toMatchObject({
      event: "review.request",
      payload: {
        project: "web",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        autoApprove: true,
      },
    });

    const again = await deliver(hook.url, signed(hook.secret, body), body);
    expect(await again.json()).toEqual({ ignored: "already reviewed" });
    expect(bob).toHaveLength(1);

    const next = githubPr({ action: "synchronize" }, "sha-2");
    await deliver(hook.url, signed(hook.secret, next), next);
    expect(bob).toHaveLength(2);
  });

  it("falls back to the PR author when no reviewer is set", async () => {
    const hook = await configure("web", { provider: "github" });
    const ada = await listen("ada");
    const body = githubPr();
    await deliver(hook.url, signed(hook.secret, body), body);
    expect(ada.map((f) => f.event)).toEqual(["review.request"]);
    expect(ada[0]!.payload.autoApprove).toBe(false);
  });

  it("accepts GitLab merge request events with the shared token", async () => {
    const hook = await configure("api", { provider: "gitlab", reviewer: "bob" });
    const bob = await listen("bob");
    const body = gitlabMr("open");
    expect((await deliver(hook.url, { "x-gitlab-token": "nope" }, body)).status).toBe(401);
    expect((await deliver(hook.url, { "x-gitlab-token": hook.secret }, body)).status).toBe(200);
    expect(bob[0]!.payload).toMatchObject({
      host: "gitlab.example.com",
      repository: "acme/web",
      number: 3,
    });
  });
});
