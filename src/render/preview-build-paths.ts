import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { relativePathSchema } from '../contracts/common.js';
import type { RenderRecord } from '../contracts/render.js';
import { isForbiddenSourcePath, validateCanonicalDirectory } from '../project/paths.js';

export const currentPreviewMarker = '.current';
export const previewOutputStagingSuffix = '.staging';

export async function previewBuildsRoot(stateDir: string, create = false): Promise<string> {
 if (create) await mkdir(stateDir, { recursive: true });
 const builds = path.join(await realpath(stateDir), 'builds');
 if (create) await mkdir(builds, { recursive: true });
 return validateCanonicalDirectory(builds, { requireCanonical: true });
}

export function permittedFile(file: string): boolean {
 return relativePathSchema.safeParse(file).success && !isForbiddenSourcePath(file);
}

export function renderPreviewMember(record: RenderRecord): string | undefined {
 const prefix = `/renders/${record.renderId}/`;
 // The metadata stores the literal member path, before URL encoding in the browser.
 const previewPath = record.previewUrl ? /^https?:\/\/[^/?#]+(\/[^?#]*)$/.exec(record.previewUrl)?.[1] : prefix + 'index.html';
 if (!previewPath?.startsWith(prefix) || previewPath.includes('%')) return;
 const member = previewPath.slice(prefix.length);
 if (permittedFile(member)) return member;
}

/** Validate a saved URL against the manifest actually read from the selected generation. */
export async function verifySavedPreviewMember(stateDir: string, record: RenderRecord): Promise<string> {
 const { loadVerifiedPreviewOutput } = await import('./preview-output-store.js');
 return (await loadVerifiedPreviewOutput(stateDir, record)).entryFile;
}
