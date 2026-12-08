import {
  EnvironmentId,
  ProjectId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  resolveDispatchWorkflow,
  type ProjectBoard,
  type ProjectBoardMoveResult,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../../test/render";
import "~/index.css";
import { makeThreadFixture } from "~/test-fixtures";
import { GitHubProjectBoard, RepoIssuesPanel } from "./GitHubProjectBoard";

const { runMove, boardOverride, useBoardQuery, useProject, useProjectOverviewThreads } = vi.hoisted(
  () => ({
    runMove: vi.fn(),
    boardOverride: vi.fn<() => ProjectBoard | undefined>(),
    useBoardQuery: vi.fn<() => { status: "missing"; canCreate: boolean } | undefined>(),
    useProject: vi.fn<() => { repositoryIdentity: RepositoryIdentity | null }>(),
    useProjectOverviewThreads: vi.fn(),
  }),
);

vi.mock("../../state/projectBoard", () => {
  const allowed = Atom.make(true);
  const permissionAtom = () => allowed;
  return {
    projectBoard: {
      watch: () => null,
      create: { permissionAtom },
      move: { permissionAtom },
      configure: { permissionAtom },
      addStatuses: { permissionAtom },
    },
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => runMove }));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => {
    const overridden = useBoardQuery();
    if (overridden) return { ...query, data: overridden };
    const board = boardOverride();
    return board ? { ...query, data: { ...query.data, board } } : query;
  },
}));
vi.mock("~/state/entities", () => ({
  useVisibleThreadShells: () => [waitingThread],
  useProject,
  useServerConfigs: () =>
    new Map([[environmentId, { environment: { capabilities: { issues: true } } }]]),
}));
vi.mock("../../state/projectOverview", () => ({ useProjectOverviewThreads }));

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project");
const board = {
  id: "board",
  title: "Planning",
  url: "https://github.com/users/acme/projects/1",
  fields: [
    {
      id: "status",
      name: "Status",
      type: "SINGLE_SELECT",
      options: [
        { id: "backlog", name: "Backlog", color: "GRAY" },
        { id: "ready", name: "Ready", color: "GREEN" },
      ],
    },
  ],
  items: [
    {
      id: "card",
      kind: "issue",
      title: "Fix persistence",
      url: "https://github.com/acme/web/issues/42",
      number: 42,
      state: "open",
      repository: "acme/web",
      labels: [{ name: "bug", color: "ff0000" }],
      pullRequests: [],
      updatedAt: "2026-11-24T00:00:00Z",
      fields: [{ fieldId: "status", values: ["backlog"] }],
    },
    {
      id: "old-card",
      kind: "draft",
      title: "Old draft",
      url: "https://github.com/users/acme/projects/1",
      number: null,
      state: "open",
      repository: "acme/web",
      labels: [],
      pullRequests: [],
      updatedAt: "2026-11-22T00:00:00Z",
      fields: [{ fieldId: "status", values: ["Removed status"] }],
    },
  ],
} satisfies ProjectBoard;
const waitingThread = {
  environmentId,
  id: ThreadId.make("waiting-thread"),
  title: "Board agent",
  archivedAt: null,
  hasPendingUserInput: true,
  modelSelection: { model: "test-model" },
  pullRequests: [],
  issues: [{ host: "github.com", scope: "acme/web", key: "42" }],
};
const query = { data: { status: "ready", board }, error: null };

const mount = (onOpenIssue = vi.fn()) =>
  render(
    <GitHubProjectBoard
      environmentId={environmentId}
      projectId={projectId}
      scope="acme/web"
      onOpenIssue={onOpenIssue}
    />,
  );
const cardName = { name: /#42 Fix persistence/ };

it("moves and rolls back a card, and offers the same move by keyboard", async () => {
  runMove.mockReset();
  const denied = Promise.withResolvers<{ _tag: "Success"; value: ProjectBoardMoveResult }>();
  runMove.mockReturnValueOnce(denied.promise);
  runMove.mockResolvedValue({ _tag: "Success", value: { status: "moved" } });
  await using screen = await mount();
  const backlog = screen.getByRole("region", { name: "Backlog" });
  const ready = screen.getByRole("region", { name: "Ready" });
  const unknown = screen.getByRole("region", { name: "No value" });
  await userEvent.dragAndDrop(backlog.getByRole("button", cardName), unknown);
  expect(runMove).not.toHaveBeenCalled();
  await userEvent.dragAndDrop(backlog.getByRole("button", cardName), ready);
  await expect.element(ready.getByRole("button", cardName)).toBeVisible();
  const payload = {
    environmentId,
    input: { projectId, boardId: board.id, fieldId: "status", itemId: "card", optionId: "ready" },
  };
  expect(runMove).toHaveBeenCalledExactlyOnceWith(payload);

  await act(() =>
    denied.resolve({ _tag: "Success", value: { status: "grant-access", credential: "gh" } }),
  );
  await expect.element(backlog.getByRole("button", cardName)).toBeVisible();
  const alert = screen.getByRole("alert");
  await expect.element(alert).toBeVisible();
  expect(alert.element().textContent).toContain("gh auth refresh -h github.com -s project");

  const moveTo = backlog.getByRole("button", { name: "Move Fix persistence" });
  (moveTo.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("menuitem", { name: "Ready" })).toBeVisible();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(ready.getByRole("button", cardName)).toBeVisible();
  expect(runMove).toHaveBeenCalledTimes(2);
  expect(runMove).toHaveBeenLastCalledWith(payload);
  runMove.mockReset();
});

it("opens an issue card, links its live threads, and collapses a status group", async () => {
  const onOpenIssue = vi.fn();
  await using screen = await mount(onOpenIssue);
  const backlog = screen.getByRole("region", { name: "Backlog" });
  await expect
    .element(backlog.getByRole("link", { name: "Board agent: Awaiting Input" }))
    .toHaveAttribute("href", "/env/waiting-thread");
  await backlog.getByRole("button", cardName).click();
  expect(onOpenIssue).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ scope: "acme/web", key: "42", tracker: "github" }),
  );
  const heading = backlog.getByRole("button", { name: "Backlog 1", exact: true });
  await heading.click();
  await expect.element(heading).toHaveAttribute("aria-expanded", "false");
  await expect.element(backlog.getByRole("button", cardName)).not.toBeInTheDocument();
  await heading.click();
  await expect.element(backlog.getByRole("button", cardName)).toBeVisible();
  await userEvent.fill(screen.getByRole("textbox", { name: "Filter Project items" }), "bug");
  await expect.element(screen.getByText("Old draft")).not.toBeInTheDocument();
  await expect.element(backlog.getByRole("button", cardName)).toBeVisible();
});

it("drags to a mapped field and shows its whole-column Dispatch WIP limit under a filter", async () => {
  boardOverride.mockReset();
  runMove.mockReset();
  const status = {
    id: "stage",
    name: "Delivery stage",
    type: "SINGLE_SELECT",
    options: [
      { id: "incoming", name: "New", color: "GREEN" },
      { id: "busy", name: "Working", color: "YELLOW" },
      { id: "verified", name: "Verified", color: "BLUE" },
    ],
  };
  const mapped = {
    ...board,
    fields: [...board.fields, status],
    items: board.items.map((item) => ({
      ...item,
      fields: [
        ...item.fields,
        { fieldId: status.id, values: [item.kind === "issue" ? "incoming" : "busy"] },
      ],
    })),
  };
  const settings = {
    fieldId: status.id,
    roles: { intake: "incoming", ready: "incoming", active: "busy", done: "verified" },
    limits: { busy: 2 },
  };
  boardOverride.mockReturnValue({
    ...mapped,
    workflow: { ...resolveDispatchWorkflow(mapped, settings), counts: { incoming: 1, busy: 3 } },
  });
  runMove.mockResolvedValue({ _tag: "Success", value: { status: "moved" } });
  try {
    await using screen = await mount();
    const working = screen.getByRole("region", { name: "Working" });
    await expect.element(working.getByText("Old draft")).toBeVisible();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Filter Project items" }),
      "Fix persistence",
    );
    await expect.element(working.getByText("Old draft")).not.toBeInTheDocument();
    await expect
      .element(working.getByText("3 / 2"))
      .toHaveAttribute("aria-label", "3 / 2 · Over the Dispatch WIP limit for the whole column");
    const card = screen.getByRole("region", { name: "New" }).getByRole("button", cardName);
    await userEvent.dragAndDrop(card, working);
    expect(runMove).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: { projectId, boardId: board.id, fieldId: "stage", itemId: "card", optionId: "busy" },
    });
  } finally {
    boardOverride.mockReset();
    runMove.mockReset();
  }
});

const identity = {
  canonicalKey: "github.com/acme/web",
  displayName: "acme/web",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/web.git",
  },
  provider: SourceControlProviderKind.make("github"),
} satisfies RepositoryIdentity;
const parentThreadId = ThreadId.make("coordinator");
const threadRef = { environmentId, threadId: parentThreadId };
const delegated = {
  environmentId,
  projectId,
  lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
} as const;

function setupOverview(repositoryIdentity: RepositoryIdentity | null) {
  useProject.mockReturnValue({ repositoryIdentity });
  useProjectOverviewThreads.mockReturnValue({
    threads: [
      makeThreadFixture({
        ...delegated,
        id: ThreadId.make("waiting"),
        title: "Discuss edge case",
        hasPendingUserInput: true,
      }),
      makeThreadFixture({
        ...delegated,
        id: ThreadId.make("finished"),
        title: "Review fix",
        latestRun: {
          runId: RunId.make("complete"),
          status: "completed",
          requestedAt: null,
          startedAt: null,
          completedAt: "2026-11-24T02:00:00Z",
          assistantMessageId: null,
        },
      }),
      makeThreadFixture({
        ...delegated,
        id: ThreadId.make("archived"),
        title: "Previous fix",
        archivedAt: "2026-11-01T00:00:00Z",
      }),
    ],
    pending: false,
    error: null,
  });
}

it("groups children, preserves the board filter and older-thread choice, and opens a child thread", async () => {
  setupOverview(identity);
  await using screen = await render(
    <RepoIssuesPanel threadRef={threadRef} projectId={projectId} />,
  );
  const filter = screen.getByRole("textbox", { name: "Filter Project items" });
  await filter.fill("persistence");
  const overview = screen.getByRole("button", { name: "Overview" });
  await overview.click();
  const waiting = screen
    .getByRole("region", { name: "Waiting on you" })
    .getByRole("link", { name: "Discuss edge case" });
  await expect.element(waiting).toBeVisible();
  await expect
    .element(
      screen
        .getByRole("region", { name: "Ready for review" })
        .getByRole("link", { name: "Review fix" }),
    )
    .toBeVisible();
  const older = screen.getByRole("link", { name: "Previous fix" });
  await expect.element(older).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Show older resolved threads (1)" }).click();
  await expect.element(older).toBeVisible();
  await screen.getByRole("button", { name: "Board" }).click();
  await expect.element(filter).toHaveValue("persistence");
  await overview.click();
  await expect.element(older).toBeVisible();
  await waiting.click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/env/waiting"));
});

it("opens the Overview when the repository has no linked GitHub Project", async () => {
  setupOverview(identity);
  useBoardQuery.mockReturnValueOnce({ status: "missing", canCreate: false });
  await using screen = await render(
    <RepoIssuesPanel threadRef={threadRef} projectId={projectId} />,
  );
  await expect
    .element(screen.getByText("No GitHub Project is linked to this repository."))
    .toBeVisible();
  await screen.getByRole("button", { name: "Overview" }).click();
  await expect.element(screen.getByRole("link", { name: "Discuss edge case" })).toBeVisible();
});

it("opens directly to the Overview for a project without a GitHub repository", async () => {
  setupOverview(null);
  await using screen = await render(
    <RepoIssuesPanel threadRef={threadRef} projectId={projectId} />,
  );
  await expect.element(screen.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Discuss edge case" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Board" })).not.toBeInTheDocument();
});
