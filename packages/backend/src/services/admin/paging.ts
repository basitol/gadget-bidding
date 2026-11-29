import { Request, Response } from 'express';

/** One page of an admin list: `?page=` from the query (1 when missing or not a whole number), a fixed size per list. */
export type Page = { page: number; limit: number; skip: number };

/** What a paged service returns: this page's rows and how many there are in all. */
export type Paged<T> = { items: T[]; total: number };

export const pageFrom = (req: Request, limit: number): Page => {
  const n = Number(req.query.page);
  const page = Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : 1;
  return { page, limit, skip: (page - 1) * limit };
};

export const paginationOf = (p: Page, total: number) => ({
  page: p.page,
  limit: p.limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / p.limit)),
});

/** `{ success, data, pagination }`, the shape the dashboard's paged tables read. */
export const sendPage = <T>(res: Response, p: Page, result: Paged<T>) =>
  res.json({ success: true, data: result.items, pagination: paginationOf(p, result.total) });

/** Slice a list that's already in memory (sorted in code, so it can't be paged in the query). */
export const slicePage = <T>(rows: T[], p: Page): Paged<T> => ({ items: rows.slice(p.skip, p.skip + p.limit), total: rows.length });
