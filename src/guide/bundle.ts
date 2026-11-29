import { lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DesignError } from '../contracts/common.js';
import type { GuideBundle, GuideSection } from '../contracts/guide.types.js';
import { hashBytes, readProjectBytes, resolveProjectPath } from '../project/paths.js';
import { membersDigest, type DigestMember } from '../publication/digests.js';
import { GUIDE_FILES } from './guide.constants.js';

export async function readGuideBundle(root: string, gitCommit?: string): Promise<GuideBundle> {
 let size = 0;
 for (const name of GUIDE_FILES) { const stat = await lstat(await resolveProjectPath(root, name)); if (!stat.isFile() || (size += stat.size) > 256 * 1024) throw new DesignError('publication_invalid', 'Guide bundle exceeds its ordinary-file byte limit'); }
 const members: DigestMember[] = [], sections: GuideSection[] = [];
 let actual = 0;
 for (const name of GUIDE_FILES) {
  const bytes = await readProjectBytes(root, name); actual += bytes.length;
  if (actual > 256 * 1024) throw new DesignError('publication_invalid', 'Guide changed beyond its byte limit');
  members.push({ path: name, hash: hashBytes(bytes), size: bytes.length });
  sections.push({ id: name === 'SKILL.md' ? 'workflow' : name.slice('references/'.length, -3), path: name, text: bytes.toString('utf8') });
 }
 const sha256 = membersDigest(members), identity = { version: gitCommit ? `git:${gitCommit}` : `content:${sha256.slice(7)}`, sha256 };
 return { identity, sections, text: `# Helpra Design guide\n\nVersion: ${identity.version}\nSHA-256: ${identity.sha256}\n\n${sections.map(section => `## ${section.path}\n\n${section.text}`).join('\n\n')}` };
}
export function createLocalGuide(): () => Promise<GuideBundle> {
 const root = fileURLToPath(new URL('../../skills/helpra-design/', import.meta.url));
 return () => readGuideBundle(root);
}
