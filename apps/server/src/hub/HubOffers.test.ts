// @effect-diagnostics processEnvInEffect:off -- the service reads its Hub settings from the environment.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProcessRunner } from "../processRunner.ts";
import { HubOffers, layer } from "./HubOffers.ts";
import { TeamMarketplace } from "./TeamMarketplace.ts";

// Skills are sent as plain SKILL.md text, everything else as JSON.
const parseBody = (text: string) => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

function setup(status: number, configured = true, responseBody: unknown = {}) {
  const requests: Array<{ url: string; auth: string | undefined; body: unknown }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({
        url: request.url,
        auth: request.headers.authorization,
        body:
          request.body._tag === "Uint8Array"
            ? parseBody(new TextDecoder().decode(request.body.body))
            : null,
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(responseBody), { status }),
      );
    }),
  );
  if (configured) {
    process.env.SL_HUB_URL = "http://hub.test/";
    process.env.SL_HUB_TOKEN = "secret";
    process.env.SL_HUB_ORG = "acme";
  } else {
    delete process.env.SL_HUB_URL;
    delete process.env.SL_HUB_TOKEN;
  }
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  // What `gh auth token` prints on this machine; null when gh has no login.
  const machine = { gh: null as string | null, calls: 0 };
  // Orgs written to Claude Code's settings, undefined once the machine leaves the Hub.
  const marketplaceOrgs: Array<string | undefined> = [];
  const gh = ProcessRunner.of({
    run: () =>
      Effect.sync(() => {
        machine.calls++;
        return {
          stdout: machine.gh === null ? "" : `${machine.gh}\n`,
          stderr: "",
          code: ChildProcessSpawner.ExitCode(machine.gh === null ? 1 : 0),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  return {
    requests,
    machine,
    marketplaceOrgs,
    layer: layer.pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
      Layer.provide(Layer.succeed(ProcessRunner, gh)),
      Layer.provide(
        Layer.succeed(TeamMarketplace, {
          apply: (org) => Effect.sync(() => void marketplaceOrgs.push(org)),
        }),
      ),
    ),
  };
}

describe("HubOffers", () => {
  it.effect("reports an unconfigured environment", () => {
    const { layer: testLayer } = setup(200, false);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.members).configured).toBe(false);
      expect((yield* offers.policies).configured).toBe(false);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("lists the org's members", () => {
    const { requests, layer: testLayer } = setup(200, true, {
      members: [{ login: "ada", name: null, role: "member", online: true }],
    });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.members).members.map((m) => m.login)).toEqual(["ada"]);
      expect(requests[0]?.url).toBe("http://hub.test/v1/orgs/acme/members");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("lists shared skills and publishes one as plain text", () => {
    const { requests, layer: testLayer } = setup(200, true, {
      name: "review",
      version: 2,
      skills: [{ name: "review", content: "---\nname: review\n---", project: null }],
    });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.skills).skills.map((skill) => skill.name)).toEqual(["review"]);
      expect(requests[0]?.url).toBe("http://hub.test/v1/orgs/acme/skills");

      const published = yield* offers.publishSkill({
        name: "review",
        content: "---\nname: review\n---",
        project: "web",
      });
      expect(published).toEqual({ name: "review", version: 2 });
      expect(requests[1]).toMatchObject({
        url: "http://hub.test/v1/orgs/acme/projects/web/skills/review",
        body: "---\nname: review\n---",
      });
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("explains why a skill was refused", () => {
    const refused = setup(403, true, { error: "only org admins can publish org-level skills" });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      const failure = yield* offers
        .publishSkill({ name: "review", content: "x" })
        .pipe(Effect.flip);
      expect(failure.detail).toBe("only org admins can publish org-level skills");
    }).pipe(Effect.provide(refused.layer));
  });

  it.effect("reads and sets the owner's rule for linking", () => {
    const { requests, layer: testLayer } = setup(200, true, {
      policies: [{ peer: null, delegation: "ask" }],
    });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.policies).policies).toEqual([{ peer: null, delegation: "ask" }]);
      yield* offers.setPolicy({ peer: "bob", delegation: "deny" });
      expect(requests[1]).toMatchObject({
        url: "http://hub.test/v1/orgs/acme/policy",
        body: { peer: "bob", delegation: "deny" },
      });
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("signs in with this machine's GitHub account and the requests follow at once", () => {
    const {
      requests,
      machine,
      marketplaceOrgs,
      layer: testLayer,
    } = setup(200, false, {
      token: "session-1",
      login: "ada",
      members: [{ login: "ada", name: null, role: "member", online: true }],
    });
    const input = { org: "acme", project: "", repos: {} };
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.hubStatus).configured).toBe(false);
      expect((yield* offers.members).configured).toBe(false);

      const bad = yield* offers.setHub({ ...input, url: "not a url" }).pipe(Effect.flip);
      expect(bad.reason).toBe("invalid_config");
      // No GitHub on this machine and no saved session: nothing to sign in with.
      const signedOut = yield* offers
        .setHub({ ...input, url: "http://hub.test/" })
        .pipe(Effect.flip);
      expect(signedOut.reason).toBe("login_failed");
      expect(requests).toHaveLength(0);
      expect(marketplaceOrgs).toEqual([]);

      machine.gh = "gho_machine";
      yield* offers.setHub({
        url: "http://hub.test/",
        org: "Acme",
        project: "web",
        repos: { web: "/work/web" },
      });
      // The machine's GitHub token went to the Hub once, with the org it vouches for.
      expect(requests[0]).toMatchObject({
        url: "http://hub.test/v1/auth/github",
        body: { token: "gho_machine", org: "acme" },
      });
      const status = yield* offers.hubStatus;
      expect(status).toMatchObject({
        configured: true,
        source: "app",
        url: "http://hub.test",
        org: "acme",
        login: "ada",
        repos: { web: "/work/web" },
      });
      expect(JSON.stringify(status)).not.toContain("session-1");
      expect(JSON.stringify(status)).not.toContain("gho_machine");
      // Joining the org brings its plugin marketplace to Claude Code.
      expect(marketplaceOrgs).toEqual(["acme"]);

      // Requests use the new setup without a restart.
      expect((yield* offers.members).configured).toBe(true);
      expect(requests.at(-1)).toMatchObject({
        url: "http://hub.test/v1/orgs/acme/members",
        auth: "Bearer session-1",
      });

      // Without GitHub on the machine, saving keeps the saved session for the same Hub only.
      machine.gh = null;
      yield* offers.setHub({ ...input, url: "http://hub.test" });
      expect((yield* offers.hubConfig)?.token).toBe("session-1");
      const moved = yield* offers.setHub({ ...input, url: "http://other.test" }).pipe(Effect.flip);
      expect(moved.reason).toBe("login_failed");

      yield* offers.clearHub;
      expect((yield* offers.members).configured).toBe(false);
      expect(marketplaceOrgs.at(-1)).toBeUndefined();
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("prefers GH_TOKEN over gh, and says why the Hub refuses", () => {
    const {
      requests,
      machine,
      layer: testLayer,
    } = setup(403, false, {
      error: "not an active member of acme on GitHub",
    });
    process.env.GH_TOKEN = "ghp_env";
    machine.gh = "gho_machine";
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      const refused = yield* offers
        .setHub({
          url: "http://hub.test",
          org: "acme",
          project: "",
          repos: {},
        })
        .pipe(Effect.flip);
      expect(machine.calls).toBe(0);
      expect(requests[0]?.body).toEqual({ token: "ghp_env", org: "acme" });
      expect(refused).toMatchObject({
        reason: "login_failed",
        detail: "not an active member of acme on GitHub",
      });
      expect((yield* offers.hubStatus).configured).toBe(false);
    }).pipe(Effect.provide(testLayer));
  });
});
