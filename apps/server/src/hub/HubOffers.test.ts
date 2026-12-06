// @effect-diagnostics processEnvInEffect:off -- the service reads its Hub settings from the environment.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { ProcessRunner } from "../processRunner.ts";
import { HubOffers, layer } from "./HubOffers.ts";
import { TeamMarketplace } from "./TeamMarketplace.ts";

const offer = { taskId: "t-1", from: "ada", project: "web", prompt: "fix the build" };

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
  it.effect("reports an unconfigured environment and refuses to answer", () => {
    const { layer: testLayer } = setup(200, false);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.list).configured).toBe(false);
      const failure = yield* offers.respond({ taskId: "t-1", accept: true }).pipe(Effect.flip);
      expect(failure.reason).toBe("not_configured");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("lists offers and answers one through the Hub, then forgets it", () => {
    const { requests, layer: testLayer } = setup(200);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      expect(yield* offers.list).toEqual({ configured: true, offers: [offer], running: [] });

      expect(yield* offers.respond({ taskId: "t-1", accept: true })).toBe("accepted");
      expect(requests).toEqual([
        {
          url: "http://hub.test/v1/tasks/t-1/respond",
          auth: "Bearer secret",
          body: { accept: true },
        },
      ]);
      expect((yield* offers.list).offers).toEqual([]);
      const again = yield* offers.respond({ taskId: "t-1", accept: true }).pipe(Effect.flip);
      expect(again.reason).toBe("unknown_offer");
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("drops an offer the Hub already settled", () => {
    const stale = setup(409);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      const failure = yield* offers.respond({ taskId: "t-1", accept: false }).pipe(Effect.flip);
      expect(failure.reason).toBe("hub_refused");
      expect((yield* offers.list).offers).toEqual([]);
    }).pipe(Effect.provide(stale.layer));
  });

  it.effect("replaceAll swaps the whole list", () => {
    const { layer: testLayer } = setup(200);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      yield* offers.replaceAll([{ ...offer, taskId: "t-2" }]);
      expect((yield* offers.list).offers.map((o) => o.taskId)).toEqual(["t-2"]);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("sends a task and follows it through the Hub's updates", () => {
    const { requests, layer: testLayer } = setup(200, true, { id: "t-9", status: "offered" });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      const task = yield* offers.create({
        to: "ada",
        kind: "delegate",
        prompt: "fix",
        project: "web",
      });
      expect(task).toMatchObject({ taskId: "t-9", to: "ada", status: "offered", output: "" });
      expect(requests[0]).toMatchObject({
        url: "http://hub.test/v1/orgs/acme/tasks",
        auth: "Bearer secret",
        body: { to: "ada", kind: "delegate", prompt: "fix", project: "web" },
      });

      yield* offers.updateSent("t-9", { status: "running" });
      yield* offers.appendSentOutput("t-9", "reading files");
      yield* offers.appendSentOutput("t-9", "[tool: Edit]");
      yield* offers.updateSent("t-9", {
        status: "done",
        result: "fixed",
        branch: "agent-task/t-9",
      });
      yield* offers.appendSentOutput("unknown", "ignored");
      expect((yield* offers.listSent).tasks).toEqual([
        {
          ...task,
          status: "done",
          result: "fixed",
          branch: "agent-task/t-9",
          output: "reading files\n[tool: Edit]",
        },
      ]);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("surfaces the Hub's reason when a task is refused", () => {
    const refused = setup(403, true, { error: "recipient does not accept delegated tasks" });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      const failure = yield* offers
        .create({ to: "ada", kind: "delegate", prompt: "fix" })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({
        reason: "hub_refused",
        detail: "recipient does not accept delegated tasks",
      });
      expect((yield* offers.listSent).tasks).toEqual([]);
    }).pipe(Effect.provide(refused.layer));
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

  it.effect("shows what teammates' agents run here and stops it through the Hub", () => {
    const { requests, layer: testLayer } = setup(200);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      yield* offers.add(offer);
      yield* offers.markRunning({ taskId: "t-1", kind: "control", project: "web" });
      expect((yield* offers.list).running).toEqual([
        { taskId: "t-1", kind: "control", project: "web", from: "ada" },
      ]);

      yield* offers.cancel("t-1");
      expect(requests.at(-1)).toMatchObject({ url: "http://hub.test/v1/tasks/t-1/cancel" });
      yield* offers.unmarkRunning("t-1");
      expect((yield* offers.list).running).toEqual([]);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("reads and sets the owner's policy, and reads the task history", () => {
    const { requests, layer: testLayer } = setup(200, true, {
      policies: [
        { peer: null, qa: true, delegation: "ask", control: "auto", controlProjects: ["web"] },
      ],
      tasks: [],
    });
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.policies).policies[0]?.controlProjects).toEqual(["web"]);
      yield* offers.setPolicy({
        qa: true,
        delegation: "ask",
        control: "ask",
        controlProjects: ["web"],
      });
      expect(requests[1]).toMatchObject({
        url: "http://hub.test/v1/orgs/acme/policy",
        body: { control: "ask", controlProjects: ["web"] },
      });
      expect((yield* offers.history).tasks).toEqual([]);
    }).pipe(Effect.provide(testLayer));
  });

  it.effect("keeps the Discord setup, hides the token and refuses typos", () => {
    const { layer: testLayer } = setup(200);
    return Effect.gen(function* () {
      const offers = yield* HubOffers;
      expect((yield* offers.discordStatus).configured).toBe(false);

      const bad = yield* offers
        .setDiscord({ token: "abc", allowed: ["not-a-number"], channel: "", guild: "" })
        .pipe(Effect.flip);
      expect(bad.reason).toBe("invalid_config");
      const noToken = yield* offers
        .setDiscord({ allowed: ["123456789012345678"], channel: "", guild: "" })
        .pipe(Effect.flip);
      expect(noToken.reason).toBe("invalid_config");

      yield* offers.setDiscord({
        token: " bot-token ",
        allowed: ["123456789012345678"],
        channel: "",
        guild: "987654321098765432",
      });
      expect(yield* offers.discordConfig).toEqual({
        token: "bot-token",
        allowed: ["123456789012345678"],
        channel: "",
        guild: "987654321098765432",
      });
      const status = yield* offers.discordStatus;
      expect(status).toMatchObject({ configured: true, source: "app", tokenSet: true });
      expect(JSON.stringify(status)).not.toContain("bot-token");

      // Saving again without a token keeps the saved one.
      yield* offers.setDiscord({ allowed: ["123456789012345679"], channel: "", guild: "" });
      expect((yield* offers.discordConfig)?.token).toBe("bot-token");

      yield* offers.setDiscordConnection("connected");
      expect((yield* offers.discordStatus).connection).toBe("connected");
      yield* offers.clearDiscord;
      expect((yield* offers.discordStatus).configured).toBe(false);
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
    const input = { org: "acme", project: "", repos: {}, controlProjects: [] };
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
        controlProjects: ["web"],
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
        controlProjects: ["web"],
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
          controlProjects: [],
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
