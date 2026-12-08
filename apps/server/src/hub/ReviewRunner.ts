import type { PullRequestReviewCommentDraft, PullRequestReviewVerdict } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { assembleProjectContext } from "../context/ProjectContext.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import { reviewPositionInPatch } from "../pullRequest/pullRequestReviewPosition.ts";
import { runTask } from "./TaskRunner.ts";

export interface ReviewRequest {
  readonly runId: string;
  readonly project: string;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly autoApprove: boolean;
}

export interface Finding {
  readonly path: string;
  readonly line: number;
  readonly severity: "blocking" | "suggestion";
  readonly body: string;
}

export interface ReviewOutput {
  readonly summary: string;
  readonly findings: ReadonlyArray<Finding>;
}

const MAX_PATCH_CHARS = 120_000;
const DEFAULT_HIDE = ["**/.env*", "**/*.pem", "**/*.key"];

export function buildReviewPrompt(input: {
  readonly title: string;
  readonly patch: string;
  readonly context: string | undefined;
}): string {
  return [
    "You are reviewing a pull request. Do not modify anything; you may read files in this checkout.",
    "Check correctness and regressions, security, and the team's conventions. If review skills are installed, use them.",
    input.context === undefined ? "" : `Team context:\n${input.context}`,
    `Pull request: ${input.title}`,
    "Reply with ONLY a JSON object, no prose around it:",
    '{"summary": string, "findings": [{"path": string, "line": number (line in the NEW file), "severity": "blocking" | "suggestion", "body": string}]}',
    'Use "blocking" only for bugs, regressions, security problems or clear convention violations. An empty findings list means the change is fine.',
    `Diff:\n${input.patch.slice(0, MAX_PATCH_CHARS)}`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

/** The model's answer, tolerating a fenced block or surrounding prose. Null when unusable. */
export function parseReview(text: string): ReviewOutput | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const candidates = [fenced, text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    try {
      const value = JSON.parse(candidate);
      if (typeof value?.summary !== "string" || !Array.isArray(value.findings)) continue;
      const findings: Array<Finding> = value.findings.flatMap((f: any) =>
        typeof f?.path === "string" &&
        Number.isInteger(f.line) &&
        f.line > 0 &&
        typeof f.body === "string" &&
        f.body.trim() !== ""
          ? [
              {
                path: f.path,
                line: f.line,
                severity:
                  f.severity === "blocking" ? ("blocking" as const) : ("suggestion" as const),
                body: f.body,
              },
            ]
          : [],
      );
      return { summary: value.summary, findings };
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Turns a review into what the forge takes. Findings on lines the diff does not show cannot be
 * anchored, so they go into the summary instead of being dropped. Approval needs a fully read diff.
 */
export function toSubmission(input: {
  readonly review: ReviewOutput;
  readonly patch: string;
  readonly autoApprove: boolean;
  readonly diffTruncated: boolean;
}): {
  readonly verdict: PullRequestReviewVerdict;
  readonly body: string;
  readonly comments: ReadonlyArray<PullRequestReviewCommentDraft>;
} {
  const comments: Array<PullRequestReviewCommentDraft> = [];
  const unanchored: Array<string> = [];
  for (const finding of input.review.findings) {
    const position = reviewPositionInPatch(input.patch, finding.path, finding.line, "new");
    const body = finding.severity === "blocking" ? `**Blocking:** ${finding.body}` : finding.body;
    if (position === null) unanchored.push(`- \`${finding.path}:${finding.line}\` ${body}`);
    else {
      comments.push({
        path: finding.path,
        ...(position.oldPath === undefined ? {} : { oldPath: position.oldPath }),
        position: position.position,
        body,
      });
    }
  }
  const blocking = input.review.findings.some((f) => f.severity === "blocking");
  const verdict: PullRequestReviewVerdict = blocking
    ? "request-changes"
    : input.autoApprove && !input.diffTruncated
      ? "approve"
      : "comment";
  const body = [
    input.review.summary,
    unanchored.length === 0 ? "" : `Other findings:\n${unanchored.join("\n")}`,
    input.diffTruncated ? "_The diff was too large to read in full._" : "",
  ]
    .filter((part) => part !== "")
    .join("\n\n");
  return { verdict, body, comments };
}

export type ReviewResult =
  | {
      readonly status: "submitted";
      readonly verdict: PullRequestReviewVerdict;
      readonly comments: number;
    }
  | { readonly status: "skipped"; readonly reason: string };

/** Reviews a PR with the local agent and posts the verdict with the user's own forge login. */
export const reviewPullRequest = Effect.fnUntraced(function* (input: {
  readonly request: ReviewRequest;
  readonly repoDir: string;
  /** The `claude` binary; overridable for tests. */
  readonly command?: string;
}) {
  const projects = yield* ProjectService;
  const pullRequests = yield* PullRequestService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { request, repoDir } = input;

  const project = yield* projects.getByWorkspaceRoot(repoDir);
  if (Option.isNone(project)) {
    return { status: "skipped", reason: "this checkout is not a T3 Code project" } as ReviewResult;
  }
  const ref = {
    projectId: project.value.id,
    host: request.host,
    repository: request.repository,
    number: request.number,
  };
  const detail = yield* pullRequests.detail(ref);
  const diff = yield* pullRequests.diff(ref);
  const context = yield* assembleProjectContext({
    cwd: repoDir,
    personalDir: null,
    fileSystem,
    path,
  });

  const outcome = yield* runTask({
    task: {
      taskId: request.runId,
      project: request.project,
      prompt: buildReviewPrompt({ title: request.title, patch: diff.patch, context }),
      hideGlobs: DEFAULT_HIDE,
    },
    repoDir,
    ...(input.command === undefined ? {} : { command: input.command }),
    onEvent: () => {},
  });
  const review = outcome.status === "done" ? parseReview(outcome.result) : null;
  if (review === null) {
    return {
      status: "skipped",
      reason: "the agent did not return a usable review",
    } as ReviewResult;
  }

  const submission = toSubmission({
    review,
    patch: diff.patch,
    autoApprove: request.autoApprove,
    diffTruncated: diff.truncated || diff.nextCursor !== null,
  });
  yield* pullRequests.submitReview({
    ...ref,
    ...(detail.headSha === undefined ? {} : { expectedHeadSha: detail.headSha }),
    ...submission,
  });
  return {
    status: "submitted",
    verdict: submission.verdict,
    comments: submission.comments.length,
  } as ReviewResult;
});
