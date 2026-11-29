import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { type Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createHubOfferEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hub-offers:list",
    tag: WS_METHODS.hubOffersList,
    // The Hub pushes offers to the server, not to clients, so the settings card polls.
    staleTimeMs: 5_000,
  });
  return {
    list,
    respond: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-offers:respond",
      tag: WS_METHODS.hubOffersRespond,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
  };
}
