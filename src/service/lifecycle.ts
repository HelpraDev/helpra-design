import type { OperationActor, OperationDispatcher, OperationInput, OperationName, OperationOutput } from '../contracts/operations.js';
import type { OperationResult } from '../contracts/common.js';

/** Tracks accepted work through its final awaited side effect. */
export class InFlightTasks {
  private readonly active = new Set<Promise<unknown>>();
  track<T>(work: () => Promise<T>): Promise<T> {
    const task = Promise.resolve().then(work);
    this.active.add(task);
    void task.then(() => this.active.delete(task), () => this.active.delete(task));
    return task;
  }
  async drain(): Promise<void> {
    while (this.active.size) await Promise.allSettled([...this.active]);
  }
}

export function drainingOperations(dispatcher: OperationDispatcher) {
  const tasks = new InFlightTasks();
  let closing = false;
  function execute<N extends OperationName>(name: N, input: OperationInput<N>, actor: OperationActor): Promise<OperationResult<OperationOutput<N>>>;
  function execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>>;
  function execute(name: string, input: unknown, actor: OperationActor): Promise<OperationResult<unknown>> {
    if (closing) return Promise.resolve({ ok: false, error: { code: 'service_unavailable', message: 'The local service is shutting down.' } });
    return tasks.track(() => dispatcher.execute(name, input, actor));
  }
  const listNames = dispatcher.listOperationNames;
  const operations: OperationDispatcher = {
    execute,
    listOperations: (actor) => dispatcher.listOperations(actor),
    ...(listNames ? { listOperationNames: (actor) => listNames(actor) } : {}),
  };
  return { operations, stop() { closing = true; }, drain: () => tasks.drain() };
}
