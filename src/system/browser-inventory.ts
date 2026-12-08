import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { System } from '../contracts/system.js';
import { assertRelativePath, isForbiddenSourcePath } from '../project/paths.js';
import type { AdmitTreeMember } from '../publication/digests.js';

export const SYSTEM_BROWSER_JSON_BYTES = 2 * 1024 * 1024;
export type SystemBrowserMode = 'local' | 'external';
export const browserPreviewPath = /^components\/[^/]+\/preview\.html$/;
const canonicalSchema = z.object({ manifest: z.string().optional(), tokens: z.string().optional() });

export function canonicalBrowserDocuments(system: System) {
  const canonical = canonicalSchema.parse(system.extensions?.canonical ?? {});
  const relative = (file: string) => {
    if (!file.startsWith('design-system/') || isForbiddenSourcePath(file)) {
      throw new DesignError('forbidden_path', 'Canonical document leaves saved system');
    }
    assertRelativePath(file);
    return file.slice('design-system/'.length);
  };
  return {
    manifest: relative(canonical.manifest ?? 'design-system/manifest.json'),
    tokens: relative(canonical.tokens ?? 'design-system/tokens.json'),
  };
}

export function admitSystemBrowserMembers(system?: System, mode: SystemBrowserMode = 'local'): AdmitTreeMember {
  const canonical = system && canonicalBrowserDocuments(system);
  const configFiles = new Set(['system.json', ...(canonical ? Object.values(canonical) : [])]);
  let count = 0, bytes = 0, previewBytes = 0;
  return member => {
    if (++count > 2048 || member.size > 16 * 1024 * 1024 || (bytes += member.size) > 64 * 1024 * 1024) {
      throw new DesignError('resource_limit', 'System source exceeds browser limits');
    }
    if ((configFiles.has(member.path) || mode === 'external' && member.path === 'tokens.css') &&
        member.size > SYSTEM_BROWSER_JSON_BYTES) {
      throw new DesignError('resource_limit', 'System configuration exceeds browser limit');
    }
    if (browserPreviewPath.test(member.path) && (member.size > 1024 * 1024 || (previewBytes += member.size) > 8 * 1024 * 1024)) {
      throw new DesignError('resource_limit', 'Preview metadata exceeds browser limit');
    }
  };
}
