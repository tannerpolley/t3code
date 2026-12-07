import type { PDFDocumentProxy } from "pdfjs-dist";
import { useGT } from "gt-react";
import { BookmarkIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";

import { usePdfBookmarks } from "./pdfBookmarks";

type OutlineNode = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];
type OutlineRow = { id: string; title: string; depth: number; dest: unknown };

// shortcut: a flat list capped at 500 rows; virtualize or collapse levels if larger outlines matter.
const MAX_OUTLINE_ROWS = 500;

function flattenOutline(nodes: readonly OutlineNode[] | null): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const visit = (items: readonly OutlineNode[], depth: number, parent: string) => {
    for (const [index, item] of items.entries()) {
      if (rows.length >= MAX_OUTLINE_ROWS) return;
      const id = `${parent}.${index}`;
      rows.push({ id, title: item.title, depth, dest: item.dest });
      visit(item.items as OutlineNode[], depth + 1, id);
    }
  };
  visit(nodes ?? [], 0, "");
  return rows;
}

const ROW_CLASS =
  "block w-full cursor-pointer wrap-break-word rounded-md py-1 pr-2 text-left text-xs hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:outline-none focus-visible:ring-inset disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent";

export function PdfBookmarksPopover(props: {
  document: PDFDocumentProxy;
  page: number;
  resolvePage: (dest: unknown) => Promise<number | null>;
  onJump: (page: number) => void;
}) {
  const gt = useGT();
  const { enabled, bookmarks, setBookmark } = usePdfBookmarks();
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [outline, setOutline] = useState<{
    document: PDFDocumentProxy;
    rows: OutlineRow[];
  } | null>(null);
  const rows = outline?.document === props.document ? outline.rows : null;
  const bookmarked = bookmarks.some((bookmark) => bookmark.page === props.page);
  const pageLabel = (page: number) => gt`Page ${{ number: String(page + 1) }}`;
  const jump = (page: number) => {
    setOpen(false);
    props.onJump(page);
  };
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    setLabel("");
    if (!next || rows !== null) return;
    const document = props.document;
    void document.getOutline().then(
      (nodes) => setOutline({ document, rows: flattenOutline(nodes) }),
      () => setOutline({ document, rows: [] }),
    );
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={<Button type="button" size="icon-xs" variant="ghost" aria-label={gt`Bookmarks`} />}
      >
        <BookmarkIcon className="size-3.5" fill={bookmarked ? "currentColor" : "none"} />
      </PopoverTrigger>
      <PopoverPopup align="end" width="sm" padding="compact">
        <div className="flex max-h-80 flex-col gap-2 overflow-y-auto">
          {enabled ? (
            <>
              {bookmarked ? (
                <Button size="xs" variant="outline" onClick={() => setBookmark(props.page, null)}>
                  {gt`Remove bookmark on page ${{ number: String(props.page + 1) }}`}
                </Button>
              ) : (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    setBookmark(props.page, label);
                    setLabel("");
                  }}
                >
                  <Input
                    size="sm"
                    value={label}
                    maxLength={80}
                    aria-label={gt`Bookmark label`}
                    placeholder={pageLabel(props.page)}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                  <Button type="submit" size="xs" variant="outline">
                    {gt`Add`}
                  </Button>
                </form>
              )}
              {bookmarks.length ? (
                <ul aria-label={gt`My bookmarks`}>
                  {bookmarks.map((bookmark) => (
                    <li key={bookmark.page} className="flex items-center gap-1">
                      <button
                        type="button"
                        className={`${ROW_CLASS} min-w-0 pl-2`}
                        disabled={bookmark.page >= props.document.numPages}
                        onClick={() => jump(bookmark.page)}
                      >
                        {bookmark.label || pageLabel(bookmark.page)}
                      </button>
                      {bookmark.label ? (
                        <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                          {bookmark.page + 1}
                        </span>
                      ) : null}
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Remove bookmark on page ${{ number: String(bookmark.page + 1) }}`}
                        onClick={() => setBookmark(bookmark.page, null)}
                      >
                        <XIcon />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}
          {rows?.length ? (
            <div>
              <p className="px-2 py-1 text-2xs font-medium text-muted-foreground">
                {gt`Document outline`}
              </p>
              <ul>
                {rows.map((row) => (
                  <li key={row.id}>
                    <button
                      type="button"
                      className={ROW_CLASS}
                      style={{ paddingLeft: 8 + Math.min(row.depth, 6) * 12 }}
                      disabled={!row.dest}
                      onClick={() => {
                        void props.resolvePage(row.dest).then(
                          (page) => {
                            if (page !== null && page >= 0 && page < props.document.numPages)
                              jump(page);
                          },
                          // A broken destination leaves the reader where they are.
                          () => undefined,
                        );
                      }}
                    >
                      {row.title}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : rows ? (
            <p className="px-2 text-xs text-muted-foreground">{gt`This PDF has no outline.`}</p>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
