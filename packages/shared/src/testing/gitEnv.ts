import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
// oxlint-disable-next-line t3code/no-global-process-runtime -- jsdom setup runs before the Effect runtime and cannot import node:sea.
const repositoryEnv = unsetInheritedGitRepositoryEnv(process.env, process.platform);
for (const name of Object.keys(repositoryEnv)) {
  delete process.env[name];
}
