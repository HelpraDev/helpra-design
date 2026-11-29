import type { Coverage, Diagnostic } from './common.js';
import type { FileContent, Manifest, ProjectTopology, RevisionFile, RevisionRecord } from './project.js';

export type SnapshotReadRecord = Readonly<Omit<RevisionRecord, 'files' | 'coverage'>> & {
 readonly available: boolean; // Whether the revision has durable snapshot history.
 readonly files: readonly Readonly<RevisionFile>[];
 readonly coverage: Readonly<Omit<Coverage, 'warnings'>> & { readonly warnings: readonly Readonly<Diagnostic>[] };
};

/** One validated immutable manifest and verified member bytes, owned by one operation. */
export interface SnapshotReader {
 readonly record: SnapshotReadRecord;
 readonly members: Pick<ReadonlyMap<string, Readonly<RevisionFile>>, 'get' | 'has'>;
 readBytes(path: string): Promise<Uint8Array>;
 readFile(path: string): Promise<FileContent>;
}

export interface SnapshotTopology { manifest: Manifest; topology: ProjectTopology }
export type ProjectFileAdmission = 'generated-stylesheet';
/** One operation owns the counters across live revision discovery and immutable reads. */
export interface ProjectReadBudget {
 check(): void;
 timeLeft(): number;
 entries(count?: number): void;
 admitFile(size: number, admission?: ProjectFileAdmission): void;
 file(size: number, admission?: ProjectFileAdmission): void;
 nodes(count?: number, depth?: number): void;
 runSync<T>(work: () => T): T;
 parseSource<T>(source: string, parse: () => T, kind?: 'typescript'): T;
 parseJson<T>(source: string, validate: (value: unknown) => T): T;
}
export interface SnapshotReadOptions { requireSaved?: boolean; readOnly?: boolean; budget?: ProjectReadBudget }

/** Locator from an already verified published generation; member bytes remain checked per read. */
export interface SnapshotSelectionLocation {
 artboardPath: string;
 pagePath: string;
 canvasPath: string;
 pageId: string;
 canvasId: string;
}
