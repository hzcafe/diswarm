export function pageBounds(count: number, size: number, requested: number) {
  const pages = Math.max(1, Math.ceil(count / size));
  const index = Math.max(0, Math.min(requested, pages - 1));
  const start = index * size; const end = (index + 1) * size;
  return { index, pages, start, end, more: end < count };
}

export function pageOf<T>(items: readonly T[], size: number, requested: number) {
  const page = pageBounds(items.length, size, requested);
  return { ...page, items: items.slice(page.start, page.end) };
}

export function cursorPage<T, C>(rows: readonly T[], size: number, cursor: (row: T) => C) {
  const last = rows.length > size ? rows[size - 1] : undefined;
  return { items: rows.slice(0, size), next: last === undefined ? null : cursor(last) };
}

export function* scanRows<C, T>(after: C, size: number, read: (after: C, limit: number) => T[], cursor: (row: T) => C) {
  for (;;) {
    const rows = read(after, size);
    yield* rows;
    const last = rows[size - 1];
    if (last === undefined) return;
    after = cursor(last);
  }
}

export async function collectVisible<T, R>(rows: Iterable<T>, limit: number, select: (row: T) => Promise<R | undefined>) {
  const found: R[] = [];
  for (const row of rows) {
    const item = await select(row);
    if (item === undefined) continue;
    found.push(item);
    if (found.length === limit) break;
  }
  return found;
}
