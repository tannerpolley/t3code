import { describe, expect, it } from "vite-plus/test";

import { pinnedFileStatus, pinnedProjectKey, setFilePinned } from "./pinnedFiles";

describe("pinned files", () => {
  it("pins once, unpins, and keeps projects apart", () => {
    const one = pinnedProjectKey("env", "one", "/repo");
    const two = pinnedProjectKey("env", "two", "/repo");
    let pins = setFilePinned({}, one, "a.ts", true);
    pins = setFilePinned(pins, one, "b.ts", true);
    pins = setFilePinned(pins, one, "a.ts", true);
    pins = setFilePinned(pins, two, "a.ts", true);
    expect(pins).toEqual({ [one]: ["b.ts", "a.ts"], [two]: ["a.ts"] });
    pins = setFilePinned(pins, one, "a.ts", false);
    pins = setFilePinned(pins, one, "b.ts", false);
    expect(pins).toEqual({ [two]: ["a.ts"] });
  });

  it("calls a file missing only when a complete listing lacks it", () => {
    const entries = [{ path: "src/a.ts", kind: "file" }];
    expect(pinnedFileStatus("src/a.ts", { entries, truncated: false }, false)).toBe("ok");
    expect(pinnedFileStatus("src/b.ts", { entries, truncated: false }, false)).toBe("missing");
    expect(pinnedFileStatus("src/b.ts", { entries, truncated: true }, false)).toBe("ok");
    expect(pinnedFileStatus("src/b.ts", null, false)).toBe("ok");
    expect(pinnedFileStatus("gone/b.ts", null, true)).toBe("unavailable");
  });
});
