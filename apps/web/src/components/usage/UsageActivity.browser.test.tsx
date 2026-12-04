import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  type UsageActivity,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { UsageActivitySection } from "./UsageActivity";

vi.mock(import("../../state/session"), () => ({
  useEnvironmentsWithScope: (environments: readonly { environmentId: EnvironmentId }[]) =>
    new Set(environments.map(({ environmentId }) => environmentId)),
}));

vi.mock(import("../../state/server"), () => {
  const activity: UsageActivity = {
    last24Hours: { breakdown: [], topThreads: [] },
    last7Days: {
      breakdown: [
        {
          driver: ProviderDriverKind.make("antigravity"),
          model: "gemini-4-carbon",
          effort: "high",
          role: "review",
          runs: 3,
          recordedTokens: null,
        },
      ],
      topThreads: [
        {
          threadId: ThreadId.make("review-42"),
          title: "Release review",
          runs: 1,
          recordedTokens: 900,
        },
        {
          threadId: ThreadId.make("qa-43"),
          title: "Quality checks",
          runs: 4,
          recordedTokens: 70,
        },
        {
          threadId: ThreadId.make("audit-44"),
          title: "Audit",
          runs: 2,
          recordedTokens: 70,
        },
      ],
    },
  };
  const activityAtom = Atom.make(AsyncResult.success(activity));
  return { serverEnvironment: { usageActivity: () => activityAtom } as never };
});

it("switches periods and shows the token-ranked threads in their environment", async () => {
  await using screen = await render(
    <UsageActivitySection
      environments={[{ environmentId: EnvironmentId.make("remote"), label: "Remote" }]}
      input={{ hiddenDrivers: [] }}
    />,
  );
  await expect.element(screen.getByText("No runs in this period.")).toBeVisible();
  await screen.getByRole("button", { name: "Last 7d" }).click();
  await expect.element(screen.getByText("gemini-4-carbon high")).toBeVisible();
  await expect.element(screen.getByText("Software Reviewer")).toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Top threads by recorded tokens" }))
    .toBeVisible();
  const rows = screen.getByRole("listitem");
  await expect.element(rows.nth(0)).toHaveTextContent("Release review1 run · 900 tokens");
  await expect.element(rows.nth(1)).toHaveTextContent("Quality checks4 runs · 70 tokens");
  await expect.element(rows.nth(2)).toHaveTextContent("Audit2 runs · 70 tokens");
  await expect
    .element(screen.getByRole("link", { name: "Release review" }))
    .toHaveAttribute("href", "/remote/review-42");
});
