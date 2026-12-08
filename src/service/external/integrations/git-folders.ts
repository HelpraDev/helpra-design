import { gitSubdirSchema, type GitFolders, type GitSourceKind } from '../../../contracts/external-integrations.js';

export const gitFolderDepth = 6;
const gitFolderLimit = 300;
const manifests: Record<GitSourceKind, readonly string[]> = {
  project: ['design.json', 'design.manifest.json'],
  system: ['system.json'],
};

export const isGitManifest = (kind: GitSourceKind, name: string) => manifests[kind].includes(name);

export class GitFolderHints {
  private readonly paths = new Map([['', false]]);
  truncated = false;
  constructor(private readonly kind: GitSourceKind) {}

  directory(path: string): boolean {
    return this.admit(path, false);
  }

  private admit(path: string, manifest: boolean): boolean {
    if (!gitSubdirSchema.safeParse(path).success) return false;
    if (this.paths.has(path)) {
      if (manifest) this.paths.set(path, true);
      return true;
    }
    if (path.split('/').length > gitFolderDepth) {
      this.truncated = true;
      return false;
    }
    if (this.paths.size > gitFolderLimit) {
      this.truncated = true;
      if (!manifest) return false;
      const replace = [...this.paths].findLast(([directory, tagged]) => directory && !tagged);
      if (!replace) return false;
      this.paths.delete(replace[0]);
    }
    this.paths.set(path, manifest);
    return true;
  }

  file(path: string): void {
    const slash = path.lastIndexOf('/');
    if (path.startsWith('/') || !isGitManifest(this.kind, path.slice(slash + 1))) return;
    const folder = path.slice(0, slash < 0 ? 0 : slash);
    this.admit(folder, true);
  }

  result(): GitFolders {
    const items = [...this.paths].map(([path, manifest]) => ({ path, manifest }));
    if (items.length === 1 && !items[0]?.manifest) items.length = 0;
    items.sort((a, b) => Number(b.manifest) - Number(a.manifest) ||
      a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path, 'en'));
    return { items, truncated: this.truncated };
  }
}
