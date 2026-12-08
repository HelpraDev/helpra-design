export function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
 if (!signal) return work;
 let abort = (): void => undefined;
 const cancelled = new Promise<never>((_, reject) => {
  abort = () => reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
 });
 return Promise.race([work, cancelled]).finally(() => signal.removeEventListener('abort', abort));
}
