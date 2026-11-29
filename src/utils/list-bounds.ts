import { z } from 'zod';

/**
 * Upper bound for the rows ONE list response may carry. Every school-scoped list endpoint applies it, so no request can make the server read and serialise an unbounded
 * table. It is far above what a real school has (a few thousand rows at the very most), so existing clients see no change; a response that reaches it is flagged with the
 * header `X-Result-Truncated: true` (see app.ts) and the heavier lists accept `limit` and `offset` to read the rest.
 */
export const MAX_LIST_ROWS = 5000;

/** The optional paging parameters of the lists that can grow large: `limit` (1..MAX_LIST_ROWS, default MAX_LIST_ROWS) and `offset`. */
export const pageQueryShape = {
  limit: z.coerce.number({ error: 'limit must be an integer' }).int('limit must be an integer').min(1, `limit must be between 1 and ${MAX_LIST_ROWS}`).max(MAX_LIST_ROWS, `limit must be between 1 and ${MAX_LIST_ROWS}`).optional(),
  offset: z.coerce.number({ error: 'offset must be an integer' }).int('offset must be an integer').min(0, 'offset must not be negative').max(10_000_000, 'offset is too large').optional(),
};

export interface PageInput { limit?: number | undefined; offset?: number | undefined }

/** Prisma `take` / `skip` for a list: the caller's page, or the first MAX_LIST_ROWS rows. */
export function pageArgs(page?: PageInput): { take: number; skip: number } {
  return { take: page?.limit ?? MAX_LIST_ROWS, skip: page?.offset ?? 0 };
}
