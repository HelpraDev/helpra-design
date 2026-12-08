// Link settled SSE revisions. A missed event, a new file, or an old service requires a full refresh.
export class RenderSourceChanges {
  private readonly revisions = new Map<string, { previousRevision: string; paths: string[] }>();

  record(revision: string, previousRevision: string, paths: string[]) {
    this.revisions.set(revision, { previousRevision, paths });
    const oldest = this.revisions.keys().next().value;
    if (this.revisions.size > 32 && oldest) this.revisions.delete(oldest);
  }

  between(previous: string, next: string): Set<string> | undefined {
    const paths = new Set<string>();
    const seen = new Set<string>();
    while (previous !== next) {
      const change = this.revisions.get(next);
      if (!change || seen.has(next)) return undefined;
      seen.add(next);
      for (const path of change.paths) paths.add(path);
      next = change.previousRevision;
    }
    return paths;
  }
}
