import * as Effect from "effect/Effect";

import { ProcessRunner } from "../processRunner.ts";

const MAX_COMMITS = 5000;

/**
 * Commits per directory (the first one and two path segments) from
 * `git log --format=@ --name-only`, where "@" opens each commit's file list.
 * A commit counts once per directory however many of its files sit there.
 */
export function aggregateDirs(log: string): Record<string, number> {
  const counts = new Map<string, number>();
  let seen = new Set<string>();
  const flush = () => {
    for (const dir of seen) counts.set(dir, (counts.get(dir) ?? 0) + 1);
    seen = new Set();
  };
  for (const line of log.split("\n")) {
    if (line === "@") flush();
    else if (line.includes("/")) {
      const parts = line.split("/");
      seen.add(parts[0]!);
      if (parts.length > 2) seen.add(`${parts[0]}/${parts[1]}`);
    }
  }
  flush();
  return Object.fromEntries(counts);
}

/** This machine's user's own contribution per directory, read from the local git history. */
export const collectExpertise = Effect.fnUntraced(function* (repoDir: string) {
  const runner = yield* ProcessRunner;
  const git = (args: ReadonlyArray<string>) =>
    runner.run({
      command: "git",
      args,
      cwd: repoDir,
      timeout: "60 seconds",
      outputMode: "truncate",
    });
  const email = (yield* git(["config", "user.email"])).stdout.trim();
  if (email === "") return {};
  const log = yield* git([
    "log",
    "--no-merges",
    `-n${MAX_COMMITS}`,
    `--author=${email}`,
    "--format=@",
    "--name-only",
  ]);
  return log.code === 0 ? aggregateDirs(log.stdout) : {};
});
