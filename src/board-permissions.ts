export function cachedPermission<Keys extends [string, ...string[]]>(check: (...keys: Keys) => Promise<boolean>) {
  const results = new Map<string, Promise<boolean>>();
  return (...keys: Keys) => {
    const key = JSON.stringify(keys);
    const saved = results.get(key);
    if (saved) return saved;
    const pending = check(...keys);
    results.set(key, pending);
    return pending;
  };
}
