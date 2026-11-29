import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { type Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createVaultEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:vault:list",
    tag: WS_METHODS.vaultList,
    // Agents add entries server-side, so the open vault polls.
    staleTimeMs: 2_000,
  });
  return {
    list,
    reveal: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vault:reveal",
      tag: WS_METHODS.vaultReveal,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vault:delete",
      tag: WS_METHODS.vaultDelete,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
  };
}
