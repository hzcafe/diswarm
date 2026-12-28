export function withDeadline<T>(request: Promise<T>, ms: number, message = 'timeout'): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([request, timeout]).finally(() => clearTimeout(timer));
}
