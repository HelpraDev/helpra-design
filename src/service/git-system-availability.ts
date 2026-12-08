import { DesignError } from '../contracts/common.js';
import { editorHeartbeatMs, type GitEditorEvent } from '../contracts/external-editor-events.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import type { SystemBrowserMode } from '../system/browser-config.js';

export async function availableSystemIds(workspace: ProjectWorkspace, mode: SystemBrowserMode): Promise<Set<string>> {
  const catalog = await workspace.listDesignSystems(mode);
  return new Set(catalog.filter(item => item.available).map(item => item.systemId));
}

export const gitEventSystemId = (event: GitEditorEvent) => event.type === 'git-library-changed' ? event.systemId
  : event.target === 'project' ? undefined : event.targetId;

type Observation = (available: ReadonlySet<string>, started: number) => void;

export class SystemAvailabilityObserver {
  private readonly listeners = new Set<Observation>();
  private timer?: ReturnType<typeof setInterval>;
  private reading = false;
  private closed = false;

  constructor(private readonly read: () => Promise<ReadonlySet<string>>) {}

  subscribe(listener: Observation): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    this.timer ??= setInterval(() => { void this.poll(); }, editorHeartbeatMs).unref();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.stop();
    };
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
    this.stop();
  }

  private stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async poll(): Promise<void> {
    if (this.reading || !this.listeners.size) return;
    this.reading = true;
    const started = performance.now();
    try {
      const available = await this.read();
      for (const listener of this.listeners) listener(available, started);
    } catch (error) {
      console.warn('Git design system availability check failed:', error instanceof DesignError ? error.code : 'service_unavailable');
    } finally {
      this.reading = false;
    }
  }
}

export class GitSystemAvailability {
  private known = new Map<string, boolean>();
  private observedAt = 0;
  private unsubscribe?: () => void;
  private closed = false;

  constructor(private readonly observer: SystemAvailabilityObserver, private readonly readOne: (id: string) => Promise<boolean>,
    private readonly refreshSnapshot: () => void) {}

  replace(known: Map<string, boolean>, observedAt: number): void {
    this.known = known;
    this.observedAt = observedAt;
    this.observe();
  }

  readonly forDelta = async (id: string): Promise<boolean> => {
    const known = this.known;
    const available = await this.readOne(id);
    if (this.closed || known !== this.known) return false;
    const previous = known.get(id);
    if (previous !== undefined && previous !== available) {
      this.invalidate();
      return false;
    }
    known.set(id, available);
    this.observe();
    return available;
  };

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
  }

  private observe(): void {
    if (this.closed) return;
    if (this.known.size) {
      this.unsubscribe ??= this.observer.subscribe((available, started) => {
        if (started <= this.observedAt) return;
        this.observedAt = started;
        if ([...this.known].some(([id, known]) => known !== available.has(id))) this.invalidate();
      });
    } else {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  }

  private invalidate(): void {
    this.known = new Map();
    this.refreshSnapshot();
  }
}
