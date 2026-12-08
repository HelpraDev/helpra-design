import type { Manifest, ProjectTopology, RevisionRecord } from '../contracts/project.js';
import type { FileCache } from './file-cache.js';

export interface LiveTopologyState {
  readonly manifest: Manifest;
  readonly revision: RevisionRecord;
  readonly topology: ProjectTopology;
  readonly designSystemRoot?: string;
  readonly fromCache: boolean;
}

export interface LiveTopologyPort {
  readonly root: string;
  readonly workingCopyId: string;
  readonly fileCache?: FileCache;
  getLiveState(): Promise<LiveTopologyState>;
  refreshLiveState(): Promise<LiveTopologyState>;
  invalidateLiveState?(): void;
}
