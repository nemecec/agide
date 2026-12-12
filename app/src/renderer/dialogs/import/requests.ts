export function createPager<P extends { cursor?: string | undefined; next?: string | undefined }>(
  read: (cursor: string | undefined, first: boolean, refresh: boolean) => Promise<P>, show: (page: P) => void,
) {
  let stopped = false;
  let busy = false;
  let pendingRefresh = false;
  let shown = false;
  let first = true;
  let visibleCursor: string | undefined;
  let next: string | undefined;

  async function load(refresh: boolean) {
    if (stopped || (!refresh && shown && next === undefined)) return;
    if (busy) {
      if (refresh) pendingRefresh = true;
      return;
    }
    busy = true;
    try {
      do {
        pendingRefresh = false;
        const cursor = refresh ? visibleCursor : next;
        const pageIsFirst = refresh ? first : !shown;
        try {
          const page = await read(cursor, pageIsFirst, refresh);
          if (stopped) return;
          visibleCursor = page.cursor ?? cursor;
          first = pageIsFirst;
          next = page.next;
          shown = true;
          show(page);
        } catch (error) {
          if (!stopped && !pendingRefresh) throw error;
        }
        refresh = true;
      } while (!stopped && pendingRefresh);
    } finally { busy = false; }
  }

  return { cancel() { stopped = true; }, more: () => load(false), refresh: () => load(true) };
}

export function debouncePreview<T>(read: () => Promise<T>, show: (value: T) => void, fail: (error: unknown) => void) {
  let cancelled = false;
  const timer = setTimeout(async () => {
    try {
      const result = await read();
      if (!cancelled) show(result);
    } catch (error) {
      if (!cancelled) fail(error);
    }
  }, 180);
  return () => { cancelled = true; clearTimeout(timer); };
}
