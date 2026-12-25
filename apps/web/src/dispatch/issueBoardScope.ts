import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";

/** The `owner/name` whose linked GitHub Project the Issues board shows, if the repo is on github.com. */
export function issueBoardScope(identity: RepositoryIdentity | null | undefined) {
  return sourceControlClients
    .issueBindings(identity)
    .find((binding) => binding.host === "github.com" && binding.tracker === "github")?.scope;
}
