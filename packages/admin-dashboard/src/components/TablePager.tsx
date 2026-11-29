import { useEffect, useRef, useState } from 'react';
import type { PageResult } from '@/api';
import { Pagination } from '@/components/shared';

export type Pager = {
  page: number;
  totalPages: number;
  total: number;
  limit: number;
  setPage: (page: number) => void;
};

/** Page controls under a table. Nothing when everything fits on one page. */
export function TablePager({ pager }: { pager: Pager | null | undefined }) {
  if (!pager || pager.totalPages <= 1) return null;
  return (
    <Pagination page={pager.page} totalPages={pager.totalPages} total={pager.total} limit={pager.limit} onChange={pager.setPage} />
  );
}

/**
 * Pages over rows that are already loaded (the team, today's tasks). Back to page 1 when `resetKey`
 * changes (a tab, a search, a filter); if rows were removed and the page emptied, shows the last page.
 */
export function usePageOf<T>(rows: T[] | null | undefined, limit: number, resetKey = '') {
  const [page, setPage] = useState(1);
  const [seen, setSeen] = useState(resetKey);
  if (seen !== resetKey) {
    setSeen(resetKey);
    setPage(1);
  }
  const total = rows?.length ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const current = Math.min(page, totalPages);
  return {
    rows: rows ? rows.slice((current - 1) * limit, current * limit) : null,
    page: current,
    totalPages,
    total,
    limit,
    setPage,
  };
}

type Paging = { limit: number; total: number; totalPages: number };

/**
 * Rows the server sends a page at a time (`{ data, pagination }`). The page on screen stays while the
 * next one loads (`loading`). A new `resetKey` (another person) starts again at page 1 with nothing
 * shown; a new `refreshKey` (after a change) reloads the page you're on.
 */
export function usePagedRows<T>(load: (page: number) => Promise<PageResult<T>>, resetKey: string, refreshKey = '') {
  const loadRef = useRef(load);
  loadRef.current = load;
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<T[] | null>(null);
  const [paging, setPaging] = useState<Paging | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [seen, setSeen] = useState(resetKey);
  if (seen !== resetKey) {
    setSeen(resetKey);
    setPage(1);
    setRows(null);
    setPaging(null);
  }

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    loadRef
      .current(page)
      .then(r => {
        if (!live) return;
        const total = r.pagination?.total ?? r.data.length;
        const limit = r.pagination?.limit || Math.max(1, r.data.length);
        const totalPages = r.pagination?.totalPages ?? r.pagination?.total_pages ?? Math.max(1, Math.ceil(total / limit));
        // Rows were removed since and this page is past the end now: show the last page instead.
        if (!r.data.length && page > totalPages) {
          setPage(totalPages);
          return;
        }
        setRows(r.data);
        setPaging({ limit, total, totalPages });
      })
      .catch(e => live && setError(e))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [resetKey, refreshKey, page, attempt]);

  return {
    rows,
    setRows,
    error,
    loading,
    retry: () => setAttempt(a => a + 1),
    page,
    setPage,
    total: paging?.total ?? 0,
    totalPages: paging?.totalPages ?? 1,
    limit: paging?.limit ?? 10,
  };
}

export type PagedRows<T> = ReturnType<typeof usePagedRows<T>>;
