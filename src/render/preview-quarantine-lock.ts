const operations = new Map<string, Promise<unknown>>();

export async function withQuarantineEntry<T>(root: string, id: string, work: () => Promise<T>): Promise<T> {
 const key = JSON.stringify([root, id]);
 const next = Promise.resolve(operations.get(key)).catch(() => undefined).then(work);
 operations.set(key, next);
 try { return await next; }
 finally { if (operations.get(key) === next) operations.delete(key); }
}
