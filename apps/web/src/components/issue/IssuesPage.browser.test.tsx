import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type IssueDetail,
  type IssueListInput,
  type IssueListResult,
  type ProjectBoardResult,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { issuesSearchFromUrl } from "./issuesSearch.logic";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  useBoardFixture: false,
  dispatchEnabled: true,
  move: vi.fn(),
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useNavigate: (() => {
      const navigate = actual.useNavigate();
      return state.useBoardFixture ? navigate : state.navigate;
    }) as never,
    useSearch: (() => {
      const search = actual.useRouterState({ select: ({ location }) => location.search });
      return state.useBoardFixture ? issuesSearchFromUrl(search) : selectedIssue;
    }) as never,
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: {
          settings: { dispatchEnabled: state.dispatchEnabled },
          environment: { capabilities: { issues: true } },
        },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () =>
    state.useBoardFixture
      ? [
          {
            id: projectId,
            environmentId,
            title: "repo",
            repositoryIdentity: repositoryIdentity(projectId),
          } as ReturnType<typeof import("~/state/entities").useProjects>[number],
        ]
      : [],
  useProject: (ref) =>
    ref &&
    ({
      repositoryIdentity: repositoryIdentity(ref.projectId),
    } as ReturnType<typeof import("~/state/entities").useProject>),
  useServerConfigs: (() =>
    new Map([[environmentId, { environment: { capabilities: { issues: true } } }]])) as never,
}));
vi.mock(import("~/state/issues"), async (original) => {
  const actual = await original();
  const { useAtomValue } = await import("@effect/atom-react");
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const moves = Atom.make<ReadonlyMap<string, IssueDetail["state"]>>(new Map());
  const pending = new Map<string, IssueDetail["state"]>();
  const details = Atom.family((key: string) =>
    Atom.make((get) => {
      const entry = enteredIssues.find((issue) => issue.key === key)!;
      return AsyncResult.success({
        ...entry,
        state: get(moves).get(key) ?? entry.state,
        states: workflow,
        writable: true,
        capabilities,
        viewerPermissions: {
          setState: true,
          comment: true,
          edit: true,
          labels: true,
          assignees: true,
        },
        viewer: "octocat",
        body: "",
        comments: [],
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
      } satisfies IssueDetail);
    }),
  );
  const canWrite = Atom.make(true);
  const idle = () => {};
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (target, mountScope) =>
        state.useBoardFixture
          ? details(target.input.key)
          : actual.issueEnvironment.detail(target, mountScope),
      setState: {
        ...actual.issueEnvironment.setState,
        permissionAtom: () => canWrite,
        run: (_registry, target) =>
          Effect.sync(() => {
            state.move(target);
            pending.set(
              target.input.key,
              workflow.find((status) => status.name === target.input.state)!,
            );
          }),
      },
    },
    refreshIssueLists: () => {
      appAtomRegistry.set(moves, new Map(pending));
      pending.clear();
    },
    useIssueList: (targets: ReadonlyArray<IssueListTarget>) => {
      const published = useAtomValue(answers);
      const current = useAtomValue(moves);
      const input = targets[0]?.input;
      const result: IssueListResult = {
        entries: enteredIssues
          .filter(
            (issue) =>
              !input?.labels?.length ||
              issue.labels.some(({ name }) => input.labels?.includes(name)),
          )
          .map((issue) => ({
            ...issue,
            projectId: input?.projectId ?? issue.projectId,
            scope: input?.scope ?? issue.scope,
            state: current.get(issue.key) ?? issue.state,
          })),
        trackers: [
          {
            tracker: github,
            host: "github.com",
            projectCount: 1,
            configured: true,
            capabilities,
            detail: null,
          },
        ],
        viewers: {},
        errors: [],
        nextCursors: {},
      };
      return {
        answers: state.useBoardFixture ? [[environmentId, result]] : published,
        readAnswers: () =>
          state.useBoardFixture ? [[environmentId, result]] : state.registry.get(answers),
        isPending: false,
        error: null,
        refresh: idle,
        reload: idle,
        retry: idle,
      };
    },
  };
});

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { IssuesPage } from "./IssuesPage";
import { RepoIssuesPanel } from "../../dispatch/components/issue/GitHubProjectBoard";

vi.mock(import("~/dispatch/state/projectBoard"), async (original) => {
  const actual = await original();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const responses = Atom.family((id: ProjectId) =>
    Atom.make(AsyncResult.success(boardFixture(id))),
  );
  return {
    projectBoard: {
      ...actual.projectBoard,
      watch: (target) => responses(target.input.projectId),
    },
  };
});

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);
const repoScope = (id: ProjectId) => (id === projectId ? "owner/repo" : "owner/other");
const repositoryIdentity = (projectId: ProjectId) => ({
  canonicalKey: `github.com/${repoScope(projectId)}`,
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: `https://github.com/${repoScope(projectId)}.git`,
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "owner",
  name: repoScope(projectId).split("/")[1],
  displayName: repoScope(projectId),
});
const github = IssueTrackerKind.make("github");
const workflow = [
  { category: "open", name: "Backlog" },
  { category: "open", name: "In progress" },
  { category: "closed", name: "Done", closeReason: "completed" },
  { category: "open", name: "Todo" },
  { category: "open", name: "In review" },
] as const satisfies ReadonlyArray<IssueDetail["state"]>;
const capabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};
const enteredIssues: IssueListResult["entries"] = [
  { key: "7", title: "Restore saved issue filters", state: workflow[0], label: "bug" },
  { key: "8", title: "Keep the active tab in view", state: workflow[0], label: "bug" },
  { key: "9", title: "Refresh issues when a tab opens", state: workflow[1], label: "bug" },
  { key: "10", title: "Update contributor docs", state: workflow[1], label: "docs" },
].map(({ key, title, state, label }) => ({
  projectId,
  projectTitle: "Code",
  tracker: github,
  host: "github.com",
  scope: "owner/repo",
  key,
  displayKey: `#${key}`,
  title,
  url: `https://github.com/owner/repo/issues/${key}`,
  author: { login: "octocat", name: null, avatarUrl: null },
  state,
  createdAt: "2026-11-24T00:00:00.000Z",
  updatedAt: "2026-11-24T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [{ name: label, color: "d73a4a" }],
  commentCount: 0,
}));

function setup() {
  state.loadPage.mockReset();
  const registry = AtomRegistry.make();
  state.registry = registry;
  state.navigate.mockReset();
  state.useBoardFixture = false;
  state.dispatchEnabled = true;
  state.move.mockReset();
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

describe("IssuesPage shortcuts", () => {
  it("closes the active issue tab on the right panel close shortcut", async () => {
    using _setup = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(<IssuesPage />);
    expect(panelSurfaces()).toHaveLength(1);

    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(panelSurfaces()).toEqual([]);
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({ search: { who: "all", status: "open" } });
  });
});

function boardFixture(id: ProjectId): ProjectBoardResult {
  const scope = repoScope(id);
  return {
    status: "ready",
    board: {
      id,
      url: "https://github.com/users/owner/projects/1",
      title: "Team planning",
      viewer: "octocat",
      cost: 2,
      fields: [
        { id: "github-labels", name: "Labels", type: "LABELS", options: [] },
        {
          id: "status",
          name: "Status",
          type: "SINGLE_SELECT",
          options: [
            { id: "backlog", name: "Backlog", color: "GRAY" },
            { id: "progress", name: "In progress", color: "YELLOW" },
          ],
        },
      ],
      views: [
        {
          id: "only-bugs",
          name: "Bugs",
          filter: "label:bug",
          settings: {
            fields: ["github-labels", "status"],
            columnBy: "status",
            swimlanes: null,
            sortBy: [],
          },
        },
      ],
      labels: [
        { name: "bug", color: "d73a4a" },
        { name: "docs", color: "0000ff" },
      ],
      assignees: ["octocat"],
      milestones: ["Next"],
      types: ["Bug", "Task"],
      items: enteredIssues.map((issue) => ({
        id: issue.key,
        kind: "issue",
        title: issue.title,
        url: `https://github.com/${scope}/issues/${issue.key}`,
        number: Number(issue.key),
        state: "open",
        repository: scope,
        author: "octocat",
        labels: issue.labels.map(({ name, color }) => ({ name, color: color ?? "808080" })),
        assignees: issue.key === "7" ? ["octocat"] : [],
        milestone: "Next",
        issueType: "Task",
        subIssues: { total: 3, completed: 1 },
        pullRequest: null,
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
        fields: [
          { fieldId: "status", values: [issue.state.name === "Backlog" ? "backlog" : "progress"] },
        ],
      })),
    },
  };
}

describe("GitHub Project board", () => {
  it("keeps the Issues page name when Dispatch is off", async () => {
    setup();
    state.dispatchEnabled = false;
    await using screen = await render(<IssuesPage />);
    await expect
      .element(screen.getByRole("heading", { name: "Issues", exact: true }))
      .toBeVisible();
  });

  it("selects a repository from Issues and preserves the list filters", async () => {
    using _setup = setup();
    state.useBoardFixture = true;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <IssuesPage />
      </AppAtomRegistryProvider>,
      {
        router: "/?label=bug",
      },
    );
    await expect
      .element(screen.getByRole("heading", { name: "Projects", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /#7 Restore saved issue filters/ }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Issues and Projects" }).click();
    await page.getByRole("menuitemradio", { name: /Project board for owner\/repo/ }).click();
    await expect.element(screen.getByRole("heading", { name: "Team planning" })).toBeVisible();
    await screen.getByRole("button", { name: "Bugs", exact: true }).click();
    await expect
      .element(screen.getByRole("textbox", { name: "Filter Project items" }))
      .toHaveValue("label:bug");
    await expect.element(screen.getByText("Update contributor docs")).not.toBeInTheDocument();
    const issue = screen.getByRole("button", { name: /#9 Refresh issues when a tab opens/ });
    await expect.element(issue.getByText("bug", { exact: true })).toBeVisible();
    const viewMenu = screen.getByRole("button", { name: "View", exact: true });
    await viewMenu.click();
    await page.getByRole("menuitem", { name: /^Fields/ }).hover();
    const labels = page.getByRole("menuitemcheckbox", { name: "Labels", exact: true });
    await labels.click();
    await expect.element(labels).toHaveAttribute("aria-checked", "false");
    await userEvent.keyboard("{Escape}{Escape}");
    await expect.element(issue.getByText("bug", { exact: true })).not.toBeInTheDocument();
    await viewMenu.click();
    await page.getByRole("menuitem", { name: "Reset to view", exact: true }).click();
    await expect.element(issue.getByText("bug", { exact: true })).toBeVisible();
    await issue.click();
    expect(panelSurfaces()).toContainEqual(
      expect.objectContaining({
        kind: "issue",
        environmentId,
        projectId,
        tracker: "github",
        scope: "owner/repo",
        key: "9",
      }),
    );
    await screen.getByRole("button", { name: "Issues and Projects" }).click();
    await page.getByRole("menuitemradio", { name: "Issue list" }).click();
    await expect
      .element(screen.getByRole("button", { name: /#7 Restore saved issue filters/ }))
      .toBeVisible();
    await expect.element(screen.getByText("Update contributor docs")).not.toBeInTheDocument();
    expect(state.move).not.toHaveBeenCalled();
  });

  it("stacks collapsible groups and lets a label chip filter the narrow right panel", async () => {
    using _setup = setup();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <div className="flex w-80">
          <RepoIssuesPanel
            threadRef={scopeThreadRef(environmentId, ThreadId.make("thread-1"))}
            projectId={projectId}
          />
        </div>
      </AppAtomRegistryProvider>,
    );
    const issue = screen.getByRole("button", { name: /#7 Restore saved issue filters/ });
    await expect.element(issue).toBeVisible();
    const heading = screen.getByRole("button", { name: "Backlog 2", exact: true });
    const groups = [
      heading.element(),
      screen.getByRole("button", { name: "In progress 2", exact: true }).element(),
    ];
    expect(groups).toHaveLength(2);
    expect(groups[1]?.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      groups[0]?.getBoundingClientRect().bottom ?? 0,
    );
    await heading.click();
    await expect.element(heading).toHaveAttribute("aria-expanded", "false");
    await expect.element(issue).not.toBeInTheDocument();
    await heading.click();
    await expect.element(issue).toBeVisible();
    await screen.getByRole("button", { name: "Show details for Update contributor docs" }).click();
    await expect
      .element(page.getByRole("dialog").getByRole("link", { name: "Open on GitHub" }))
      .toHaveAttribute("href", "https://github.com/owner/repo/issues/10");
    await page.getByRole("button", { name: "docs", exact: true }).click();
    await expect
      .element(screen.getByRole("textbox", { name: "Filter Project items" }))
      .toHaveValue("label:docs");
    await expect.element(issue).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: /#\d+ Update contributor docs/ }))
      .toBeVisible();
    expect(state.move).not.toHaveBeenCalled();
  });
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

it("ignores a continuation that settles before React renders the published refresh", async () => {
  using setupState = setup();
  const { registry } = setupState;
  registry.set(answers, [[environmentId, issuePage("1", "Old first page", "old-2")]]);
  const late = Promise.withResolvers<AsyncResult.AsyncResult<IssueListResult>>();
  state.loadPage
    .mockResolvedValueOnce(AsyncResult.success(issuePage("2", "Old second page", "old-3")))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(AsyncResult.success(issuePage("5", "Refreshed second page", "new-3")))
    .mockResolvedValue(AsyncResult.success(issuePage("6", "Unexpected third page", "new-4")));
  // Hold the first-page notification until the pending command has completed. The
  // registry value is still available synchronously to code applying the response.
  const subscribe = registry.subscribe.bind(registry);
  let deliverRefresh: (() => void) | undefined;
  using _subscription = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, notify, options) =>
      subscribe(
        atom,
        (value) => {
          if (atom === answers) deliverRefresh = () => notify(value);
          else notify(value);
        },
        options,
      ),
    );
  await using screen = await render(
    <RegistryContext value={registry}>
      <IssuesPage />
    </RegistryContext>,
  );
  const loadMore = screen.getByRole("button", { name: "Load more", exact: true });
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByText("Old second page")).toBeInTheDocument();
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeVisible();
  await act(() => {
    registry.set(answers, [[environmentId, issuePage("4", "Refreshed first page", "new-2")]]);
    late.resolve(AsyncResult.success(issuePage("3", "Delayed third page", "old-4")));
  });
  await expect
    .element(screen.getByRole("button", { name: "Loading…", exact: true }))
    .not.toBeInTheDocument();
  expect(deliverRefresh).toBeTypeOf("function");
  await act(() => deliverRefresh?.());

  await expect.element(screen.getByText("Refreshed first page")).toBeInTheDocument();
  expect(screen.getByText("Refreshed second page").element()).toBeInTheDocument();
  expect(screen.getByText("Old first page").query()).toBeNull();
  expect(screen.getByText("Delayed third page").query()).toBeNull();
  expect(state.loadPage.mock.calls.map(([request]) => request.input.cursors?.[cursorKey])).toEqual([
    "old-2",
    "old-3",
    "new-2",
  ]);
});

describe("IssuesPage selection", () => {
  it("marks the linked row current when the link omits the public host", async () => {
    using setupState = setup();
    const page = issuePage("7", "Public issue", "next");
    const enterprise = issuePage("7", "Enterprise issue", "next");
    const entry = enterprise.entries[0]!;
    const enterpriseEntry = {
      ...entry,
      host: "ghe.example.com",
      url: "https://ghe.example.com/owner/repo/issues/7",
      projectId: ProjectId.make("project-2"),
    };
    const tracker = { ...enterprise.trackers[0]!, host: "ghe.example.com" };
    setupState.registry.set(answers, [
      [
        environmentId,
        {
          ...page,
          trackers: [...page.trackers, tracker],
          entries: [...page.entries, enterpriseEntry],
        },
      ],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await expect
      .element(screen.getByRole("button", { name: /Public issue/ }))
      .toHaveAttribute("aria-current", "true");
    await expect
      .element(screen.getByRole("button", { name: /Enterprise issue/ }))
      .not.toHaveAttribute("aria-current");
  });
});
