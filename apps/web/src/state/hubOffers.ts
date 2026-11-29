import { createHubOfferEnvironmentAtoms } from "@t3tools/client-runtime/state/hubOffers";
import { AuthAccessReadScope } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import { useEnvironmentsWithScope } from "./session";

export const hubOffersEnvironment = createHubOfferEnvironmentAtoms(connectionAtomRuntime);

/** Connected environments this client may read, whichever of them is linked to a Hub. */
export function useHubOfferHosts() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const readable = useEnvironmentsWithScope(connected, AuthAccessReadScope);
  return connected.filter((environment) => readable.has(environment.environmentId));
}
