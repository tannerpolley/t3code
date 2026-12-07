import { describe, expect, it } from "vite-plus/test";

import { setPdfBookmark } from "./pdfBookmarks";

describe("PDF bookmarks", () => {
  it("adds in page order, relabels, removes, and keeps files apart", () => {
    let all = setPdfBookmark({}, "a.pdf", 4, " Results ");
    all = setPdfBookmark(all, "a.pdf", 1, "");
    all = setPdfBookmark(all, "b.pdf", 4, "Other");
    all = setPdfBookmark(all, "a.pdf", 4, "Findings");
    expect(all["a.pdf"]).toEqual([
      { page: 1, label: "" },
      { page: 4, label: "Findings" },
    ]);
    all = setPdfBookmark(all, "a.pdf", 1, null);
    all = setPdfBookmark(all, "a.pdf", 4, null);
    expect(all).toEqual({ "b.pdf": [{ page: 4, label: "Other" }] });
  });
});
