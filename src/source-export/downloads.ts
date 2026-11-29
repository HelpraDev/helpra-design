import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import { LegacyExportRegistry } from './legacy.js';
import type { SourceExportManager } from './manager.js';

/** Independent two-stream capacity shared by source and legacy exports. */
export class SourceExportDownloads {
 private readonly legacy: LegacyExportRegistry;
 private readonly active = new Map<string, number>();
 constructor(workspace: WorkspaceService, private readonly manager?: SourceExportManager) { this.legacy = new LegacyExportRegistry(workspace); }
 registerLegacy(workingCopyId: string, exportId: string) { return this.legacy.register(workingCopyId, exportId); }
 async read(exportId: string) {
  const legacy = this.legacy.get(exportId); if (legacy) return legacy;
  if (!this.manager) throw new DesignError('export_not_found', 'Export is unavailable');
  return this.manager.readForDownload(exportId);
 }
 activeIds(): ReadonlySet<string> { return new Set(this.active.keys()); }
 acquire(exportId: string): () => void {
  if ([...this.active.values()].reduce((sum, count) => sum + count, 0) >= 2) throw new DesignError('export_busy', 'Download capacity is full');
  this.active.set(exportId, (this.active.get(exportId) ?? 0) + 1);
  let released = false;
  return () => {
   if (released) return;
   released = true;
   const count = (this.active.get(exportId) ?? 1) - 1;
   if (count) this.active.set(exportId, count); else this.active.delete(exportId);
  };
 }
}
