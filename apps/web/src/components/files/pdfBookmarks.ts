import * as Schema from "effect/Schema";
import { createContext, use } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";

export const PdfBookmarkSchema = Schema.Struct({ page: Schema.Number, label: Schema.String });
export type PdfBookmark = typeof PdfBookmarkSchema.Type;
export type PdfBookmarks = Readonly<Record<string, readonly PdfBookmark[]>>;

export const PDF_BOOKMARKS_STORAGE_KEY = "t3code.pdfBookmarks";
export const PdfBookmarksSchema = Schema.Record(Schema.String, Schema.Array(PdfBookmarkSchema));
const NO_BOOKMARKS: PdfBookmarks = {};

/** Identifies the project file a viewer shows. Null (attachments) offers no personal bookmarks. */
export const PdfBookmarkKeyContext = createContext<string | null>(null);

/** `label: null` removes the page's bookmark; otherwise it adds or relabels it. Pages are 0-based. */
export function setPdfBookmark(
  all: PdfBookmarks,
  fileKey: string,
  page: number,
  label: string | null,
): PdfBookmarks {
  const others = (all[fileKey] ?? []).filter((bookmark) => bookmark.page !== page);
  const next =
    label === null
      ? others
      : [...others, { page, label: label.trim() }].toSorted((a, b) => a.page - b.page);
  const { [fileKey]: _, ...rest } = all;
  return next.length ? { ...rest, [fileKey]: next } : rest;
}

export function usePdfBookmarks() {
  const fileKey = use(PdfBookmarkKeyContext);
  const [all, setAll] = useLocalStorage(
    PDF_BOOKMARKS_STORAGE_KEY,
    NO_BOOKMARKS,
    PdfBookmarksSchema,
  );
  return {
    enabled: fileKey !== null,
    bookmarks: fileKey === null ? [] : (all[fileKey] ?? []),
    setBookmark: (page: number, label: string | null) => {
      if (fileKey !== null) setAll((current) => setPdfBookmark(current, fileKey, page, label));
    },
  };
}
