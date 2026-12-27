import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Number of rows per page in tables. */
export const PAGE_SIZE = 25;

/**
 * Buttons to move between the pages of a table. Renders nothing if there is only one page.
 *
 * @param props - Offset of the first visible row, number of rows on all pages, and a handler that
 * receives the new offset.
 * @returns The buttons, or `null` if there is only one page.
 */
export function Pagination({
  offset,
  totalCount,
  onChange,
}: {
  offset: number;
  totalCount: number;
  onChange: (offset: number) => void;
}) {
  if (totalCount <= PAGE_SIZE && offset === 0) return null;
  return (
    <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
      <span>
        {Math.min(offset + 1, totalCount)}-{Math.min(offset + PAGE_SIZE, totalCount)} of{" "}
        {totalCount}
      </span>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="Previous page"
        disabled={offset === 0}
        onClick={() => onChange(Math.max(0, offset - PAGE_SIZE))}
      >
        <ChevronLeftIcon />
      </Button>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="Next page"
        disabled={offset + PAGE_SIZE >= totalCount}
        onClick={() => onChange(offset + PAGE_SIZE)}
      >
        <ChevronRightIcon />
      </Button>
    </div>
  );
}
