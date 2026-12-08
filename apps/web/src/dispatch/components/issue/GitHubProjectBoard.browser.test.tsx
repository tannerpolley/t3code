import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type ProjectBoard,
  type ProjectBoardMoveResult,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../../../test/render";
import "~/index.css";
import { GitHubProjectBoard, RepoIssuesPanel } from "./GitHubProjectBoard";

const { runMove, useProject } = vi.hoisted(() => ({
  runMove: vi.fn(),
  useProject: vi.fn<() => { repositoryIdentity: RepositoryIdentity | null }>(),
}));

vi.mock("../../state/projectBoard", () => {
  const allowed = Atom.make(true);
  const permissionAtom = () => allowed;
  return {
    projectBoard: {
      watch: () => null,
      move: { permissionAtom },
    },
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => runMove }));
vi.mock("~/state/query", () => ({ useEnvironmentQuery: () => query }));
vi.mock("~/state/entities", () => ({
  useVisibleThreadShells: () => [waitingThread],
  useProject,
  useServerConfigs: () =>
    new Map([[environmentId, { environment: { capabilities: { issues: true } } }]]),
}));
vi.mock("~/hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-24T03:00" }));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: { timestampFormat: string }) => string) =>
    select({ timestampFormat: "locale" }),
}));

const environmentId = EnvironmentId.make("env");
const projectId = ProjectId.make("project");
const board = {
  id: "board",
  title: "Planning",
  url: "https://github.com/users/acme/projects/1",
  viewer: "acme",
  cost: 1,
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
      author: null,
      labels: [{ name: "bug", color: "ff0000" }],
      assignees: [],
      milestone: null,
      issueType: null,
      subIssues: null,
      pullRequest: null,
      createdAt: "2026-11-22T00:00:00Z",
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
      author: null,
      labels: [],
      assignees: [],
      milestone: null,
      issueType: null,
      subIssues: null,
      pullRequest: null,
      createdAt: "2026-11-22T00:00:00Z",
      updatedAt: "2026-11-22T00:00:00Z",
      fields: [{ fieldId: "status", values: ["Removed status"] }],
    },
  ],
  views: [{ id: "saved", name: "Saved view", filter: null }],
  labels: [],
  assignees: [],
  milestones: [],
  types: [],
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
const storageKey = 'dispatch.board.view.["acme","board",null]';

const mount = () =>
  render(
    <GitHubProjectBoard
      environmentId={environmentId}
      projectId={projectId}
      scope="acme/web"
      onOpenIssue={vi.fn()}
    />,
  );

async function chooseHorizontal() {
  await userEvent.click(page.getByRole("button", { name: "View" }));
  await userEvent.click(page.getByRole("menuitem", { name: /^Layout/ }));
  await userEvent.click(page.getByRole("menuitemradio", { name: "Horizontal" }));
  await expect.element(page.getByRole("region", { name: "Backlog" })).toBeVisible();
}

it("switches layouts and remembers the choice only for the current view", async () => {
  localStorage.removeItem(storageKey);
  try {
    {
      await using screen = await mount();
      await expect.element(screen.getByText("Fix persistence", { exact: true })).toBeVisible();
      await chooseHorizontal();
      const card = screen.getByRole("region", { name: "Backlog" }).getByRole("listitem");
      await expect.element(card.getByText("#42", { exact: true })).toBeVisible();
      await expect.element(card.getByText("3h", { exact: true })).toBeVisible();
      await expect.element(card).not.toHaveTextContent("Fix persistence");
      await userEvent.click(screen.getByRole("button", { name: "Saved view" }));
      await expect.element(screen.getByText("Fix persistence", { exact: true })).toBeVisible();
    }
    await using screen = await mount();
    await expect
      .element(screen.getByText("Fix persistence", { exact: true }))
      .not.toBeInTheDocument();
  } finally {
    localStorage.removeItem(storageKey);
  }
});

it.each(["vertical", "horizontal"])(
  "moves and rolls back a %s card and offers the same move by keyboard",
  async (layout) => {
    localStorage.setItem(storageKey, JSON.stringify({ layout }));
    runMove.mockReset();
    const denied = Promise.withResolvers<{ _tag: "Success"; value: ProjectBoardMoveResult }>();
    runMove.mockReturnValueOnce(denied.promise);
    runMove.mockResolvedValue({ _tag: "Success", value: { status: "moved" } });
    try {
      await using screen = await mount();
      const backlog = screen.getByRole("region", { name: "Backlog" });
      const ready = screen.getByRole("region", { name: "Ready" });
      const cardName = { name: /^(?:Open #42 )?Fix persistence/ };
      const unknown = screen.getByRole("region", { name: "Removed status" });
      await userEvent.dragAndDrop(backlog.getByRole("button", cardName), unknown);
      expect(runMove).not.toHaveBeenCalled();
      await userEvent.dragAndDrop(backlog.getByRole("button", cardName), ready);
      await expect.element(ready.getByRole("button", cardName)).toBeVisible();
      const payload = {
        environmentId,
        input: {
          projectId,
          boardId: board.id,
          fieldId: "status",
          itemId: "card",
          optionId: "ready",
        },
      };
      expect(runMove).toHaveBeenCalledExactlyOnceWith(payload);

      await act(() =>
        denied.resolve({ _tag: "Success", value: { status: "grant-access", credential: "gh" } }),
      );
      await expect.element(backlog.getByRole("button", cardName)).toBeVisible();
      const alert = screen.getByRole("alert");
      await expect.element(alert).toBeVisible();
      expect(alert.element().textContent).toContain("gh auth refresh -h github.com -s project");

      const details = backlog.getByRole("button", { name: "Show details for Fix persistence" });
      (details.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      const moveTo = page.getByRole("button", { name: "Move to…" });
      await expect.element(moveTo).toBeVisible();
      (moveTo.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("menuitem", { name: "Ready" })).toBeVisible();
      await userEvent.keyboard("{ArrowDown}{Enter}");
      await expect.element(ready.getByRole("button", cardName)).toBeVisible();
      expect(runMove).toHaveBeenCalledTimes(2);
      expect(runMove).toHaveBeenLastCalledWith(payload);
    } finally {
      localStorage.removeItem(storageKey);
    }
  },
);

it("shows issue update time by default and puts inline thread indicators behind a view toggle", async () => {
  localStorage.removeItem(storageKey);
  try {
    await using screen = await mount();
    const card = screen.getByRole("region", { name: "Backlog" }).getByRole("listitem");
    const details = card.getByRole("button", { name: "Show details for Fix persistence" });
    const threadIcon = card.getByRole("link", { name: "Board agent: Waiting" });
    await expect.element(card.getByText("3h", { exact: true })).toBeVisible();
    await expect.element(threadIcon).not.toBeInTheDocument();
    await userEvent.click(details);
    await expect.element(page.getByRole("link", { name: "test-model · Waiting" })).toBeVisible();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "View" }));
    const toggle = page.getByRole("menuitemcheckbox", { name: "Show thread indicators" });
    await expect.element(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await userEvent.keyboard("{Escape}");
    await expect.element(threadIcon).toBeVisible();
    await expect.element(card.getByText("3h", { exact: true })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "View" }));
    await expect.element(toggle).toBeChecked();
    await userEvent.click(toggle);
    await userEvent.keyboard("{Escape}");
    await expect.element(card.getByText("3h", { exact: true })).toBeVisible();
    await expect.element(threadIcon).not.toBeInTheDocument();
  } finally {
    localStorage.removeItem(storageKey);
  }
});

it("always offers Count and explains why Field sum has no other options", async () => {
  localStorage.removeItem(storageKey);
  try {
    await using screen = await mount();
    await userEvent.click(screen.getByRole("button", { name: "View" }));
    await userEvent.click(page.getByRole("menuitem", { name: /^Field sum/ }));
    const count = page.getByRole("menuitemcheckbox", { name: "Count" });
    await expect.element(count).toBeChecked();
    await expect.element(page.getByRole("menuitem", { name: "No number fields" })).toBeDisabled();
    await userEvent.click(count);
    await expect.element(count).not.toBeChecked();
    await userEvent.keyboard("{Escape}{Escape}");
    await expect
      .element(screen.getByRole("button", { name: /^Backlog/ }).getByText("1", { exact: true }))
      .not.toBeInTheDocument();
  } finally {
    localStorage.removeItem(storageKey);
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
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

it("shows the linked board for a GitHub repository and explains when there is none", async () => {
  // A custom frontend on a desktop that has none of this fork's bridge methods.
  using _customFrontend = stubGlobal("desktopBridge", { isCustomFrontend: () => true });
  useProject.mockReturnValue({ repositoryIdentity: identity });
  {
    await using screen = await render(
      <RepoIssuesPanel threadRef={threadRef} projectId={projectId} />,
    );
    await expect.element(screen.getByRole("heading", { name: "Planning" })).toBeVisible();
  }
  useProject.mockReturnValue({ repositoryIdentity: null });
  await using screen = await render(
    <RepoIssuesPanel threadRef={threadRef} projectId={projectId} />,
  );
  await expect
    .element(screen.getByText("This workspace has no GitHub.com repository."))
    .toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Planning" })).not.toBeInTheDocument();
});
