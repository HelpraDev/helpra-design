import { randomUUID } from 'node:crypto';
import { DesignError, relativePathSchema } from '../../contracts/common.js';
import { hashBytes, isForbiddenSourcePath } from '../../project/paths.js';
import type { EdgeKind, SnapshotKey, VirtualMembers } from './types.js';

type Language = 'js' | 'ts' | 'css';

interface VirtualMember {
 readonly id: string;
 readonly owner: SnapshotKey;
 readonly language: Language;
 readonly code: string;
 readonly digest: string;
 readonly request: string;
}

export interface JobVirtualMembers extends VirtualMembers {
 readonly buildNonce: string;
 /** Preparation may inspect issued code without authorizing a Vite load. */
 issued(request: string, importer: string): Readonly<Pick<VirtualMember, 'owner' | 'language' | 'code'>> | undefined;
 member(id: string): VirtualMember | undefined;
}

export function isVirtualRequest(request: string): boolean {
 return request.startsWith('helpra-part:');
}

export function createVirtualMembers(buildNonce = randomUUID()): JobVirtualMembers {
 if (!/^[A-Za-z0-9_-]+$/.test(buildNonce)) throw new DesignError('invalid_input', 'Invalid virtual build identity');
 const requests = new Map<string, VirtualMember>();
 const authorized = new Map<string, VirtualMember>();
 return Object.freeze({
  buildNonce,
  issue(owner: SnapshotKey, part: string, language: Language, code: string): string {
   if (!relativePathSchema.safeParse(owner).success || isForbiddenSourcePath(owner) || /[%#]/.test(owner) ||
       !/^[a-zA-Z0-9_-]+(?::[a-zA-Z0-9_-]+)*$/.test(part) || !['js', 'ts', 'css'].includes(language)) {
    throw new DesignError('invalid_input', 'Invalid virtual member identity');
   }
   const request = 'helpra-part:' + hashBytes(owner).slice('sha256:'.length) + ':' + part;
   const digest = hashBytes(code);
   const existing = requests.get(request);
   if (existing) {
    if (existing.digest !== digest || existing.language !== language) throw new DesignError('unresolved_dependency', 'Conflicting virtual member');
    return request;
   }
   const id = '\0helpra:' + buildNonce + ':' + requests.size + '.' + language;
   requests.set(request, Object.freeze({ id, owner, language, code, digest, request }));
   return request;
  },
  issued(request: string, importer: string) {
   const entry = requests.get(request);
   if (entry?.owner === importer) return { owner: entry.owner, language: entry.language, code: entry.code };
  },
  authorize(id: string, importer: string, kind: EdgeKind): string | undefined {
   const entry = requests.get(id);
   if (!entry || entry.owner !== importer) return;
   const permitted = kind === 'generated' || (entry.language === 'css' ? kind === 'css-import' || kind === 'esm' : kind === 'esm');
   if (!permitted) return;
   authorized.set(entry.id, entry);
   return entry.id;
  },
  member(id: string): VirtualMember | undefined { return authorized.get(id); },
  read(id: string): string | undefined {
   const entry = authorized.get(id);
   return entry && hashBytes(entry.code) === entry.digest ? entry.code : undefined;
  },
 });
}
