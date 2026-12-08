export type CheckpointAdmission = 'saved' | 'present' | 'abandoned';

interface Request {
  revision?: string;
  run(revision?: string): Promise<CheckpointAdmission>;
}

interface RootWork {
  pending?: Request;
  running?: Promise<void>;
  attempted?: Request;
  succeeded?: boolean;
  finishedAt?: number;
  timer?: NodeJS.Timeout;
}

export class CheckpointMaintenance {
  private readonly roots = new Map<string, RootWork>();
  private closed = false;

  constructor(private readonly cooldownMs = 30_000) {}

  schedule(root: string, revision: string | undefined, run: Request['run']): void {
    if (this.closed) return;
    const work = this.roots.get(root) ?? {};
    this.roots.set(root, work);
    const recent = work.finishedAt !== undefined && Date.now() - work.finishedAt < this.cooldownMs;
    if (!revision && (work.pending?.revision || work.running || recent)) return;
    if (revision && revision === work.attempted?.revision && !work.running && recent && work.succeeded) {
      work.pending = undefined;
      return;
    }
    // Coalesce repeated observations while admission is in flight. Only a
    // successful outcome can satisfy a queued observation of that revision.
    work.pending = { revision, run };
    this.start(root, work);
  }

  private start(root: string, work: RootWork): void {
    if (this.closed || work.running || work.timer || !work.pending) return;
    const wait = work.finishedAt !== undefined && work.attempted?.revision !== undefined
      ? Math.max(0, work.finishedAt + this.cooldownMs - Date.now()) : 0;
    work.timer = setTimeout(() => {
      work.timer = undefined;
      const request = work.pending;
      if (this.closed || !request) return;
      work.pending = undefined;
      work.attempted = request;
      work.succeeded = false;
      work.running = request.run(request.revision).then(outcome => {
        work.succeeded = outcome === 'saved' || outcome === 'present';
        if (work.succeeded && work.pending?.revision === request.revision) work.pending = undefined;
      }).catch((error: unknown) => console.warn('Automatic checkpoint maintenance skipped', {
        root, reason: error instanceof Error ? error.message : String(error),
      })).finally(() => {
        work.running = undefined;
        work.finishedAt = Date.now();
        this.start(root, work);
      });
    }, wait).unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const work of this.roots.values()) clearTimeout(work.timer);
    await Promise.all([...this.roots.values()].map(work => work.running));
    this.roots.clear();
  }
}
