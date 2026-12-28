export function dependencyOrder<K extends string | number, T>(
  entries: Iterable<[K, T]>, prerequisites: (item: T) => readonly K[], cycle: string
) {
  type Node = { id: K; item: T; remaining: number; children: Node[] };
  const nodes = new Map<K, Node>();
  for (const [id, item] of entries) nodes.set(id, { id, item, remaining: 0, children: [] });
  const ready: Node[] = [];
  for (const node of nodes.values()) {
    const needs = prerequisites(node.item);
    node.remaining = needs.length;
    if (!node.remaining) ready.push(node);
    for (const id of needs) {
      const parent = nodes.get(id);
      if (!parent) throw new Error('Missing source prerequisite for ' + node.id);
      parent.children.push(node);
    }
  }
  for (const node of ready) {
    for (const child of node.children) if (--child.remaining === 0) ready.push(child);
  }
  if (ready.length !== nodes.size) throw new Error(cycle);
  return ready.map(node => node.id);
}
