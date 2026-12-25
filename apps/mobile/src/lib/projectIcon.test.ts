import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { describe, expect, it } from "vite-plus/test";

import { resolveProjectChipIcon, resolveProjectIconSymbol } from "./projectIcon";

const project = (title: string, projectIcon?: ProjectIconOverride) => ({
  title,
  workspaceRoot: `/work/${title}`,
  projectIcon,
});

describe("resolveProjectChipIcon", () => {
  const favicon = () => "https://env.example/favicon.png";

  it("prefers a custom icon over the favicon", () => {
    expect(
      resolveProjectChipIcon(
        project("t3code", { kind: "monogram", text: "Q7", color: "violet" }),
        null,
        favicon,
      ),
    ).toEqual({ kind: "monogram", text: "Q7", color: "violet" });
    expect(
      resolveProjectChipIcon(project("t3code", { kind: "emoji", emoji: "🚀" }), null, favicon),
    ).toEqual({ kind: "emoji", emoji: "🚀" });
    expect(
      resolveProjectChipIcon(
        project("lucide proj", { kind: "lucide", name: "rocket", color: "emerald" }),
        null,
        favicon,
      ),
    ).toEqual({ kind: "monogram", text: "LP", color: "emerald" });
  });
});

describe("resolveProjectIconSymbol", () => {
  it("resolves lucide folder icons to folder.open when open and preserves color", () => {
    expect(resolveProjectIconSymbol({ kind: "lucide", name: "folder", color: "amber" })).toEqual({
      name: "folder",
      color: "amber",
    });
    expect(
      resolveProjectIconSymbol({ kind: "lucide", name: "folder", color: "amber" }, false),
    ).toEqual({
      name: "folder",
      color: "amber",
    });
    expect(
      resolveProjectIconSymbol({ kind: "lucide", name: "folder", color: "amber" }, true),
    ).toEqual({
      name: "folder.open",
      color: "amber",
    });
  });

  it("leaves non-folder icons unchanged when open", () => {
    expect(
      resolveProjectIconSymbol(
        { kind: "lucide", name: "message-square-dashed", color: "blue" },
        true,
      ),
    ).toEqual({
      name: "text.bubble",
      color: "blue",
    });
    expect(
      resolveProjectIconSymbol({ kind: "lucide", name: "rocket", color: "emerald" }, true),
    ).toBeNull();
    expect(resolveProjectIconSymbol({ kind: "emoji", emoji: "🚀" }, true)).toBeNull();
  });
});
