type SessionProblem = 'expired' | 'changed';

export class ExternalRequestScope {
  private readonly controller = new AbortController();
  private requests = new AbortController();
  constructor(readonly csrf: string, private readonly onProblem: (problem: SessionProblem) => void) {}

  stop(): void { this.controller.abort(); }

  signal(): AbortSignal {
    return this.controller.signal;
  }

  confirm(csrf: string): void {
    if (csrf === this.csrf && this.requests.signal.aborted && !this.controller.signal.aborted) this.requests = new AbortController();
  }

  problem(problem: SessionProblem): void {
    if (this.controller.signal.aborted) return;
    if (problem === 'expired') this.stop();
    this.onProblem(problem);
  }

  async fetch(input: RequestInfo | URL, init: RequestInit): Promise<Response> {
    const signal = AbortSignal.any([this.signal(), this.requests.signal, ...(init.signal ? [init.signal] : [])]);
    signal.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set('X-CSRF-Token', this.csrf);
    const response = await fetch(input, { ...init, headers, signal, cache: 'no-store' });
    signal.throwIfAborted();
    if (response.status === 401) this.problem('expired');
    else if (response.status === 403 && response.headers.get('X-Helpra-Session-Refresh') === 'csrf') {
      this.requests.abort();
      this.problem('changed');
    }
    return response;
  }
}

let activeScope: ExternalRequestScope | undefined;

export function bindExternalRequests(scope: ExternalRequestScope): () => void {
  activeScope = scope;
  return () => {
    scope.stop();
    if (activeScope === scope) activeScope = undefined;
  };
}

export function protectedExternalFetch(input: RequestInfo | URL, init: RequestInit, csrf?: string | null): Promise<Response> {
  if (!activeScope || csrf && csrf !== activeScope.csrf) return Promise.reject(new DOMException('Session changed', 'AbortError'));
  return activeScope.fetch(input, init);
}

export function reportExternalSessionProblem(csrf: string, problem: SessionProblem): void {
  if (activeScope?.csrf === csrf) activeScope.problem(problem);
}
