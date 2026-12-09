export function pageBounds(count: number, size: number, requested: number) {
  const pages = Math.max(1, Math.ceil(count / size));
  const index = Math.max(0, Math.min(requested, pages - 1));
  const start = index * size, end = (index + 1) * size;
  return { index, pages, start, end, more: end < count };
}

export function pageOf<T>(items: readonly T[], size: number, requested: number) {
  const page = pageBounds(items.length, size, requested);
  return { ...page, items: items.slice(page.start, page.end) };
}

export function cursorPage<T, C>(rows: readonly T[], size: number, cursor: (row: T) => C) {
  return { items: rows.slice(0, size), next: rows.length > size ? cursor(rows[size - 1]!) : null };
}
