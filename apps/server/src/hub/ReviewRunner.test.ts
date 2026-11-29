// @effect-diagnostics nodeBuiltinImport:off -- the test writes a fake CLI and its canned output to disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ProjectService } from "../project/ProjectService.ts";
import { layer as processRunnerLayer } from "../processRunner.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import {
  buildReviewPrompt,
  parseReview,
  reviewPullRequest,
  toSubmission,
  type ReviewRequest,
} from "./ReviewRunner.ts";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,3 @@",
  " line1",
  "+bad line",
  " line3",
].join("\n");

const request: ReviewRequest = {
  runId: "run-1",
  project: "web",
  host: "github.com",
  repository: "acme/web",
  number: 7,
  title: "Add feature",
  autoApprove: true,
};

describe("parseReview", () => {
  it("reads fenced or bare JSON and drops malformed findings", () => {
    const json =
      '{"summary":"ok","findings":[{"path":"a","line":2,"severity":"blocking","body":"x"},{"path":"b","line":0,"body":"bad"}]}';
    for (const text of [
      json,
      "Here you go:\n```json\n" + json + "\n```",
      "prose " + json + " more",
    ]) {
      expect(parseReview(text)).toEqual({
        summary: "ok",
        findings: [{ path: "a", line: 2, severity: "blocking", body: "x" }],
      });
    }
    expect(parseReview("no json here")).toBeNull();
  });
});

describe("toSubmission", () => {
  const clean = { summary: "Looks good", findings: [] };

  it("approves a clean review only when allowed and fully read", () => {
    expect(
      toSubmission({ review: clean, patch: PATCH, autoApprove: true, diffTruncated: false })
        .verdict,
    ).toBe("approve");
    expect(
      toSubmission({ review: clean, patch: PATCH, autoApprove: false, diffTruncated: false })
        .verdict,
    ).toBe("comment");
    const truncated = toSubmission({
      review: clean,
      patch: PATCH,
      autoApprove: true,
      diffTruncated: true,
    });
    expect(truncated.verdict).toBe("comment");
    expect(truncated.body).toContain("too large");
  });

  it("requests changes on a blocking finding, anchoring it and keeping unanchored ones in the body", () => {
    const result = toSubmission({
      review: {
        summary: "Problems",
        findings: [
          { path: "src/a.ts", line: 2, severity: "blocking", body: "null deref" },
          { path: "src/a.ts", line: 99, severity: "suggestion", body: "rename" },
        ],
      },
      patch: PATCH,
      autoApprove: true,
      diffTruncated: false,
    });
    expect(result.verdict).toBe("request-changes");
    expect(result.comments).toEqual([
      {
        path: "src/a.ts",
        position: { kind: "added", newLine: 2 },
        body: "**Blocking:** null deref",
      },
    ]);
    expect(result.body).toContain("`src/a.ts:99` rename");
  });
});

describe("buildReviewPrompt", () => {
  it("includes the team context and the diff", () => {
    const prompt = buildReviewPrompt({
      title: "T",
      patch: PATCH,
      context: "## Shared\nUse Effect",
    });
    expect(prompt).toContain("Use Effect");
    expect(prompt).toContain("+bad line");
  });
});

describe("reviewPullRequest", () => {
  function setup(agentJson: string) {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sl-review-"));
    const output = NodePath.join(dir, "out.jsonl");
    NodeFS.writeFileSync(
      output,
      JSON.stringify({ type: "result", result: agentJson, is_error: false }) + "\n",
    );
    const command = NodePath.join(dir, "claude");
    NodeFS.writeFileSync(command, `#!/bin/sh\ncat "${output}"\n`);
    NodeFS.chmodSync(command, 0o755);

    const submitted: Array<any> = [];
    const projects = Layer.succeed(ProjectService, {
      getByWorkspaceRoot: () => Effect.succeedSome({ id: "project-1" }),
    } as never);
    const pullRequests = Layer.succeed(PullRequestService, {
      detail: () => Effect.succeed({ headSha: "abc123" }),
      diff: () => Effect.succeed({ patch: PATCH, truncated: false, nextCursor: null }),
      submitReview: (input: unknown) => Effect.sync(() => void submitted.push(input)),
    } as never);
    const layer = Layer.mergeAll(
      projects,
      pullRequests,
      processRunnerLayer.pipe(Layer.provideMerge(NodeServices.layer)),
    );
    return { dir, command, submitted, layer };
  }

  it.effect("reviews the diff and submits the verdict pinned to the head commit", () => {
    const { dir, command, submitted, layer } = setup(
      JSON.stringify({
        summary: "One problem",
        findings: [{ path: "src/a.ts", line: 2, severity: "blocking", body: "null deref" }],
      }),
    );
    return Effect.gen(function* () {
      const result = yield* reviewPullRequest({ request, repoDir: dir, command });
      expect(result).toEqual({ status: "submitted", verdict: "request-changes", comments: 1 });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({
        projectId: "project-1",
        repository: "acme/web",
        number: 7,
        expectedHeadSha: "abc123",
        verdict: "request-changes",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("submits nothing when the agent's answer is unusable", () => {
    const { dir, command, submitted, layer } = setup("I could not review this");
    return Effect.gen(function* () {
      const result = yield* reviewPullRequest({ request, repoDir: dir, command });
      expect(result.status).toBe("skipped");
      expect(submitted).toHaveLength(0);
    }).pipe(Effect.provide(layer));
  });
});
