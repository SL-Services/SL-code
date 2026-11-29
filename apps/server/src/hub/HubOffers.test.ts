// @effect-diagnostics processEnvInEffect:off -- the service reads its Hub settings from the environment.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { HubOffers, layer } from "./HubOffers.ts";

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
  return {
    requests,
    layer: layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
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
});
