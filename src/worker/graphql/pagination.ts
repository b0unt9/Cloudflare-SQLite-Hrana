import { invalidInput } from "./validation";

const MAX_PAGE_SIZE = 100;

/** Position of a page in a list. */
export interface PageArgs {
  readonly limit: number;
  readonly offset: number;
}

/** Items of one page and the number of items on all pages. */
export interface Page<T> {
  readonly items: T[];
  readonly totalCount: number;
}

/**
 * Checks the position of a page.
 *
 * @param args - Page position. `limit` must be 1 to 100, and `offset` must not be negative.
 * @throws {@link HranaError} `INVALID_INPUT` if it is out of range.
 */
export function assertPage({ limit, offset }: PageArgs): void {
  if (limit < 1 || limit > MAX_PAGE_SIZE || offset < 0) {
    throw invalidInput(`limit must be 1 to ${MAX_PAGE_SIZE}, and offset must not be negative`);
  }
}

/**
 * Reads a page and its totals in one transaction.
 *
 * @param db - Metadata database.
 * @param items - Query for the rows of the page.
 * @param totals - Query for a single row of totals.
 * @returns The rows and the totals.
 */
export async function queryPage<Item, Totals>(
  db: D1Database,
  items: D1PreparedStatement,
  totals: D1PreparedStatement,
): Promise<{ rows: Item[]; totals: Totals }> {
  const [itemResult, totalResult] = await db.batch([items, totals]);
  const [row] = totalResult?.results ?? [];
  if (itemResult === undefined || row === undefined) throw new Error("D1 returned no totals");
  return { rows: itemResult.results as Item[], totals: row as Totals };
}
