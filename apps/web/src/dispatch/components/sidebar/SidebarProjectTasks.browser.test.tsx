import type { ProjectTask } from "@t3tools/client-runtime/state/project-tasks";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../../test/render";

import "~/index.css";

import { SidebarProjectTasks } from "./SidebarProjectTasks";

const thread = { environmentId: "env", id: "thread", projectId: "project", title: "Build" };
const task = (over: object) =>
  ({
    kind: "monitors",
    thread,
    startedAt: null,
    ...over,
  }) as unknown as ProjectTask;

describe("SidebarProjectTasks", () => {
  it("opens the checks popover for a PR watch and navigates for other tasks", async () => {
    const onOpen = vi.fn();
    await using _screen = await render(
      <ul>
        <SidebarProjectTasks
          id="tasks:p"
          parent="p"
          depth={0}
          now={0}
          collapsed={false}
          isExpanded={() => true}
          onToggle={() => {}}
          onOpen={onOpen}
          tasks={[
            task({
              id: "pull-request-watch:github.com/o/r#441",
              description: "Watching pull request #441",
              pullRequest: {
                host: "github.com",
                repository: "o/r",
                number: 441,
                snapshot: { checksState: "passing" },
              },
            }),
            task({ id: "m", description: "tail logs" }),
          ]}
        />
      </ul>,
    );
    await userEvent.click(page.getByRole("button", { name: "Watching pull request #441" }));
    await expect.element(page.getByText("All checks have passed")).toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(page.getByText("tail logs"));
    expect(onOpen).toHaveBeenCalledOnce();
  });
});
