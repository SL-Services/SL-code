import * as Effect from "effect/Effect";

import { ProcessRunner } from "../processRunner.ts";

export interface Expert {
  readonly name: string;
  readonly email: string;
  readonly commits: number;
}

/** Parses `git shortlog -sne` output ("  12\tName <mail>"), most active first. */
export const parseShortlog = (text: string): ReadonlyArray<Expert> =>
  text
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\t(.*?)\s*<([^>]*)>\s*$/.exec(line);
      return match === null
        ? []
        : [{ commits: Number(match[1]), name: match[2]!, email: match[3]! }];
    })
    .toSorted((a, b) => b.commits - a.commits);

/** Authors ranked by commits touching `relativePath` (whole repo when omitted). */
export const expertsForPath = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly relativePath?: string;
  readonly limit?: number;
}) {
  const runner = yield* ProcessRunner;
  const result = yield* runner.run({
    command: "git",
    args: ["shortlog", "-sne", "HEAD", ...(input.relativePath ? ["--", input.relativePath] : [])],
    cwd: input.cwd,
    timeout: "10 seconds",
  });
  return result.code === 0 ? parseShortlog(result.stdout).slice(0, input.limit ?? 3) : [];
});
