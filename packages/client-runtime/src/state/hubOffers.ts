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
  const sent = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hub-tasks:list",
    tag: WS_METHODS.hubTasksList,
    staleTimeMs: 2_000,
  });
  const skills = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hub-skills:list",
    tag: WS_METHODS.hubSkillsList,
    staleTimeMs: 15_000,
  });
  const policies = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hub-policy:list",
    tag: WS_METHODS.hubPolicyList,
    staleTimeMs: 15_000,
  });
  return {
    list,
    sent,
    skills,
    policies,
    history: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hub-tasks:history",
      tag: WS_METHODS.hubTasksHistory,
      staleTimeMs: 5_000,
    }),
    setPolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-policy:set",
      tag: WS_METHODS.hubPolicySet,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(policies({ environmentId, input: {} }))),
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-tasks:cancel",
      tag: WS_METHODS.hubTasksCancel,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => {
          registry.refresh(list({ environmentId, input: {} }));
          registry.refresh(sent({ environmentId, input: {} }));
        }),
    }),
    publishSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-skills:publish",
      tag: WS_METHODS.hubSkillsPublish,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(skills({ environmentId, input: {} }))),
    }),
    members: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:hub-members:list",
      tag: WS_METHODS.hubMembersList,
      staleTimeMs: 15_000,
    }),
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-tasks:create",
      tag: WS_METHODS.hubTasksCreate,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(sent({ environmentId, input: {} }))),
    }),
    respond: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-offers:respond",
      tag: WS_METHODS.hubOffersRespond,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
  };
}
