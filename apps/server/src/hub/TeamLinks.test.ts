import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { DirectEndpoints } from "../environment/DirectEndpoints.ts";
import { LINKED_ENVIRONMENTS_OFF, PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { HubOffers } from "./HubOffers.ts";
import { TeamLinks, layer } from "./TeamLinks.ts";

const hubConfig = {
  url: "http://hub.test/",
  token: "session-1",
  org: "acme",
  project: "",
  repos: {},
  controlProjects: [],
};

function setup(
  options: {
    hubStatus?: number;
    hubBody?: unknown;
    linksEnabled?: boolean;
    projects?: ReadonlyArray<{ id: string; title: string }>;
  } = {},
) {
  const requests: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const calls: Array<{ environmentId: string; tool: string; arguments: unknown; limits: unknown }> =
    [];
  const linked: Array<unknown> = [];
  const minted: Array<unknown> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({
        url: request.url,
        auth: request.headers.authorization,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null,
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(options.hubBody ?? { ok: true }), {
          status: options.hubStatus ?? 200,
        }),
      );
    }),
  );
  const testLayer = layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(Layer.mock(HubOffers)({ hubConfig: Effect.succeed(hubConfig) })),
    Layer.provide(
      Layer.mock(PeerLinks)({
        enabled: Effect.succeed(options.linksEnabled ?? true),
        linkUnlessLinked: (input) =>
          Effect.sync(() => {
            linked.push(input);
            const now = DateTime.makeUnsafe(0);
            return {
              alreadyLinked: false,
              link: {
                environmentId: "env-bob" as never,
                label: "bob-laptop",
                urls: [input.url],
                access: input.access,
                linkedAt: now,
                expiresAt: now,
                lastReachedAt: null,
                lastError: null,
              },
            };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(EnvironmentAuth)({
        issuePairingCredential: (input) =>
          Effect.sync(() => {
            minted.push(input);
            return { id: "p-1", credential: "LINK-CODE", expiresAt: DateTime.makeUnsafe(0) };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(PeerMcpClient)({
        call: (input) =>
          Effect.sync(() => {
            calls.push({
              environmentId: input.environmentId,
              tool: input.tool,
              arguments: input.arguments,
              limits: input.limits,
            });
            return (
              input.tool === "t3_project_list"
                ? {
                    projects: options.projects ?? [{ id: "p-web", title: "web" }],
                    nextCursor: null,
                  }
                : { threadId: "t-1", projectId: "p-web", runId: "r-1" }
            ) as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(DirectEndpoints)({
        resolveAvailable: () =>
          Effect.succeed([{ kind: "tailnet" as const, httpBaseUrl: "http://bob.tail:3773" }]),
      }),
    ),
  );
  return { requests, linked, minted, calls, testLayer };
}

describe("TeamLinks", () => {
  it.effect("answers a teammate with a code capped at approval-required", () => {
    const { requests, minted, testLayer } = setup();
    return Effect.gen(function* () {
      yield* (yield* TeamLinks).answer({ requestId: "r-1", from: "ada" });
      expect(minted).toEqual([
        { purpose: "peer-link", access: "approval-required", label: "Hub · ada" },
      ]);
      expect(requests).toEqual([
        {
          url: "http://hub.test/v1/links/r-1",
          auth: "Bearer session-1",
          body: { urls: ["http://bob.tail:3773"], code: "LINK-CODE" },
        },
      ]);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("tells the asker why, without minting, when linked environments are off", () => {
    const { requests, minted, testLayer } = setup({ linksEnabled: false });
    return Effect.gen(function* () {
      yield* (yield* TeamLinks).answer({ requestId: "r-1", from: "ada" });
      expect(minted).toEqual([]);
      expect(requests[0]?.body).toEqual({ error: LINKED_ENVIRONMENTS_OFF });
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("links to the teammate at the addresses their server gave", () => {
    const { requests, linked, testLayer } = setup({
      hubBody: { urls: ["http://bob.tail:3773", "http://192.168.1.9:3773"], code: "LINK-CODE" },
    });
    return Effect.gen(function* () {
      const link = yield* (yield* TeamLinks).link("bob");
      expect(requests[0]).toMatchObject({
        url: "http://hub.test/v1/orgs/acme/links",
        body: { to: "bob" },
      });
      expect(linked).toEqual([
        {
          url: "http://bob.tail:3773",
          alternateUrls: ["http://192.168.1.9:3773"],
          pairingCode: "LINK-CODE",
          access: "approval-required",
        },
      ]);
      expect(link.label).toBe("bob-laptop");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("says why the Hub refused", () => {
    const { linked, testLayer } = setup({
      hubStatus: 403,
      hubBody: { error: "recipient does not accept teammates' agents" },
    });
    return Effect.gen(function* () {
      const failure = yield* (yield* TeamLinks).link("bob").pipe(Effect.flip);
      expect(failure).toMatchObject({
        reason: "hub_refused",
        detail: "recipient does not accept teammates' agents",
      });
      expect(linked).toEqual([]);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("starts the task in the teammate's project, supervised, on a fresh worktree", () => {
    const { calls, testLayer } = setup({
      hubBody: { urls: ["http://bob.tail:3773"], code: "LINK-CODE" },
    });
    return Effect.gen(function* () {
      const started = yield* (yield* TeamLinks).launch({
        login: "bob",
        project: "Web",
        prompt: "Fix the login bug\nIt fails on Safari.",
        baseBranch: "main",
      });
      expect(started).toEqual({
        environmentId: "env-bob",
        threadId: "t-1",
        title: "Fix the login bug",
      });
      const supervised = { runtimeMode: "approval-required", interactionMode: "default" };
      expect(calls.map(({ tool, limits }) => [tool, limits])).toEqual([
        ["t3_project_list", supervised],
        ["t3_thread_launch", supervised],
      ]);
      expect(calls[1]).toMatchObject({
        environmentId: "env-bob",
        arguments: {
          projectId: "p-web",
          title: "Fix the login bug",
          message: "Fix the login bug\nIt fails on Safari.",
          runtimeMode: "approval-required",
          workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
        },
      });
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("says when the teammate has no project by that name", () => {
    const { calls, testLayer } = setup({
      hubBody: { urls: ["http://bob.tail:3773"], code: "LINK-CODE" },
      projects: [{ id: "p-api", title: "api" }],
    });
    return Effect.gen(function* () {
      const failure = yield* (yield* TeamLinks)
        .launch({ login: "bob", project: "web", prompt: "Fix it" })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({
        reason: "launch_failed",
        detail: "bob has no project named web.",
      });
      expect(calls.map(({ tool }) => tool)).toEqual(["t3_project_list"]);
    }).pipe(Effect.provide(testLayer));
  });
});
