import { useAtom } from "@effect/atom-react";
import {
  applyIssueContinuations,
  holdIssuePages,
  issueCursorsForHost,
  createIssuePageRereader,
  type HeldIssuePage,
} from "@t3tools/client-runtime/issue-list";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueListCursors } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { issueEnvironment, useIssueList, type IssueListTarget } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";

export function usePagedIssueList(targets: ReadonlyArray<IssueListTarget>) {
  const m = useMessages();
  const list = useIssueList(targets);
  // Refreshing a list still loading would cancel it and start over, losing the scopes already read.
  useLiveRefresh(
    () => {
      if (!list.isPending) list.reload();
    },
    { key: JSON.stringify(targets) },
  );

  const [pagesAtom] = useState(() =>
    Atom.make<ReadonlyMap<EnvironmentId, HeldIssuePage>>(new Map()),
  );
  const [pages, setPages] = useAtom(pagesAtom);
  // A peer joining or leaving does not change the pages loaded for this machine.
  const keys = new Map(
    targets.map(({ environmentId, input }) => [environmentId, JSON.stringify(input)] as const),
  );
  const held = holdIssuePages(list.answers, pages, keys);
  const activeList = useRef<{ keys: typeof keys; readAnswers: typeof list.readAnswers } | null>(
    null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the mounted targets and their latest answers when a continuation settles.
  useLayoutEffect(() => {
    activeList.current = { keys, readAnswers: list.readAnswers };
    return () => {
      activeList.current = null;
    };
  });
  const loadPage = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const readPage = async (environmentId: EnvironmentId, cursors: IssueListCursors) => {
    const input = targets.find((target) => target.environmentId === environmentId)?.input;
    if (!input) return { failure: m(msg("The next page failed.")) };
    const result = await loadPage({ environmentId, input: { ...input, cursors } });
    if (result._tag !== "Failure") return result.value;
    const failure = squashAtomCommandFailure(result);
    return {
      failure: failure instanceof Error ? failure.message : m(msg("The next page failed.")),
    };
  };
  const [rereadPages] = useState(createIssuePageRereader);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refreshed first page reads the pages "Load more" had reached again from the server, so they show what changed.
  useEffect(() => {
    rereadPages(held, readPage, (environmentId, next) =>
      setPages((current) => new Map(current).set(environmentId, next)),
    );
  });
  const [loadingMore, setLoadingMore] = useState<string | null>(null);
  // One tracker group's button carries on that tracker's scopes only.
  const loadMore = async (environmentId: EnvironmentId, host: string) => {
    const page = held.get(environmentId);
    const cursors = page ? issueCursorsForHost(page.nextCursors, host) : {};
    if (!page || page.rereading || Object.keys(cursors).length === 0 || loadingMore !== null)
      return;
    setLoadingMore(`${environmentId} ${host}`);
    const result = await readPage(environmentId, cursors);
    setLoadingMore(null);
    const active = activeList.current;
    if (active?.keys.get(environmentId) !== page.list) return;
    setPages((current) =>
      applyIssueContinuations(current, active.readAnswers(), active.keys, [
        { environmentId, page, result, cursors },
      ]),
    );
  };
  return { list, held, loadMore, loadingMore };
}
