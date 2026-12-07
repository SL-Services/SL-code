import {
  isDelegatedAppThread,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// shortcut: shared context lives in the repo; Hub sync replaces this source in Phase 2.
export const SHARED_CONTEXT_DIR = ".t3/context/shared";
const MAX_LAYER_CHARS = 32_000;

const readLayer = Effect.fnUntraced(function* (input: {
  readonly dir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const names = yield* input.fileSystem
    .readDirectory(input.dir)
    .pipe(Effect.orElseSucceed(() => []));
  const parts: Array<string> = [];
  let size = 0;
  for (const name of names.filter((n) => n.endsWith(".md")).toSorted()) {
    const text = yield* input.fileSystem
      .readFileString(input.path.join(input.dir, name))
      .pipe(Effect.orElseSucceed(() => ""));
    if (text.trim() === "") continue;
    if (size + text.length > MAX_LAYER_CHARS) break;
    size += text.length;
    parts.push(`### ${name}\n${text.trim()}`);
  }
  return parts.join("\n\n");
});

/**
 * Builds the dual-layer context appended to the agent's system prompt.
 * `personalDir` is never synced anywhere; callers pass `null` to omit it
 * (e.g. when answering a remote colleague without the owner's permission).
 */
export const assembleProjectContext = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly personalDir: string | null;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { fileSystem, path } = input;
  const shared = yield* readLayer({
    dir: path.join(input.cwd, SHARED_CONTEXT_DIR),
    fileSystem,
    path,
  });
  const personal =
    input.personalDir === null
      ? ""
      : yield* readLayer({ dir: input.personalDir, fileSystem, path });
  const sections = [
    shared === "" ? "" : `## Shared project context (team-wide)\n${shared}`,
    personal === "" ? "" : `## Personal context (private to this developer)\n${personal}`,
  ].filter((section) => section !== "");
  return sections.length === 0 ? undefined : sections.join("\n\n");
});

/**
 * Whether a thread's agent may read the owner's personal notes: not when it works for someone
 * else, as a subagent or for a teammate's link below full access. A full-access link is the
 * owner's own device.
 */
export const keepsPersonalContext = (
  thread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom" | "linkOrigin">,
) =>
  !isDelegatedAppThread(thread) &&
  (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin));

// shortcut: keyed by folder name, so two projects with the same basename share notes; use repo identity when Hub projects land.
export const personalContextDir = (path: Path.Path, home: string, cwd: string) =>
  path.join(home, ".t3", "context", path.basename(cwd));
