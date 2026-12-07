import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { type Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createHubOfferEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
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
  const members = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hub-members:list",
    tag: WS_METHODS.hubMembersList,
    staleTimeMs: 15_000,
  });
  const hub = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:hub-config:get",
    tag: WS_METHODS.hubConfigGet,
    staleTimeMs: 3_000,
  });
  // A new Hub changes everything the team cards show, so each of them reads again.
  const refreshHub = (
    { environmentId }: { readonly environmentId: EnvironmentId },
    registry: any,
  ) =>
    Effect.sync(() => {
      const input = { environmentId, input: {} };
      registry.refresh(hub(input));
      registry.refresh(members(input));
      registry.refresh(policies(input));
      registry.refresh(skills(input));
    });
  return {
    hub,
    setHub: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-config:set",
      tag: WS_METHODS.hubConfigSet,
      onSuccess: refreshHub,
    }),
    clearHub: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-config:clear",
      tag: WS_METHODS.hubConfigClear,
      onSuccess: refreshHub,
    }),
    skills,
    policies,
    setPolicy: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-policy:set",
      tag: WS_METHODS.hubPolicySet,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(policies({ environmentId, input: {} }))),
    }),
    publishSkill: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-skills:publish",
      tag: WS_METHODS.hubSkillsPublish,
      onSuccess: ({ environmentId }: { readonly environmentId: EnvironmentId }, registry) =>
        Effect.sync(() => registry.refresh(skills({ environmentId, input: {} }))),
    }),
    members,
    /** Links this environment to a teammate's through the Hub. One at a time per teammate. */
    linkMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-members:link",
      tag: WS_METHODS.hubMembersLink,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.login]),
      },
    }),
    /** Starts a task on a teammate's machine, linking to it first if needed. */
    launchOnMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:hub-members:launch",
      tag: WS_METHODS.hubMembersLaunch,
    }),
  };
}
