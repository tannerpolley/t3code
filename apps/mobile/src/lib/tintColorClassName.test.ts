import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { projectIconColorClassNames } from "./projectIcon";

function sourceFiles(dir: string): string[] {
  return NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

// Uniwind resolves tintColorClassName through `accent-*` utilities; `text-*` or a bare token yields no tint.
describe("tintColorClassName", () => {
  it("project icon colors expose an accent class for SymbolView tints", () => {
    expect(projectIconColorClassNames("red").tint).toBe("accent-red-500");
  });

  it("is never fed a text-* class or a bare token", () => {
    const pattern =
      /tintColorClassName=(?:\{\s*)?"(?!accent-)|tintColorClassName=\{[^}]*(?:\)\.text\b|[?:]\s*"(?!accent-))/g;
    const offenders = sourceFiles(NodePath.join(__dirname, "..")).flatMap((file) => {
      const content = NodeFS.readFileSync(file, "utf8");
      return Array.from(content.matchAll(pattern), (match) => {
        const line = content.slice(0, match.index).split("\n").length;
        return `${file}:${line}`;
      });
    });
    expect(offenders).toEqual([]);
  });
});
