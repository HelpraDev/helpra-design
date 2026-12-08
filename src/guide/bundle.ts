import { lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DesignError } from '../contracts/common.js';
import type { GuideBundle, GuideSection } from '../contracts/guide.types.js';
import { hashBytes, isMissing, readProjectBytes, resolveProjectPath } from '../project/paths.js';
import { membersDigest, type DigestMember } from '../publication/digests.js';
import { EXTRACTION_GUIDE, GUIDE_FILES } from './guide.constants.js';
import { normalizeGuideText } from './guide-text.js';

export async function readGuideBundle(root: string, gitCommit?: string): Promise<GuideBundle> {
 let size = 0;
 const files: string[] = [];
 for (const name of GUIDE_FILES) {
  const location = await resolveProjectPath(root, name);
  const stat = await lstat(location).catch(error => {
   // Previously published guides retain their original member list and digest.
   if (gitCommit && name === EXTRACTION_GUIDE && isMissing(error)) return undefined;
   throw error;
  });
  if (!stat) continue;
  if (!stat.isFile() || (size += stat.size) > 256 * 1024) throw new DesignError('publication_invalid', 'Guide bundle exceeds its ordinary-file byte limit');
  files.push(name);
 }
 const members: DigestMember[] = [], sections: GuideSection[] = [];
 let actual = 0;
 for (const name of files) {
  const bytes = await readProjectBytes(root, name); actual += bytes.length;
  if (actual > 256 * 1024) throw new DesignError('publication_invalid', 'Guide changed beyond its byte limit');
  members.push({ path: name, hash: hashBytes(bytes), size: bytes.length });
  // The digest identifies the stored bytes, while the served text uses LF.
  sections.push({ id: name === 'SKILL.md' ? 'workflow' : name.slice('references/'.length, -3), path: name, text: normalizeGuideText(bytes.toString('utf8')) });
 }
 if (!files.includes(EXTRACTION_GUIDE) && sections[0]?.text.includes(EXTRACTION_GUIDE)) {
  throw new DesignError('publication_invalid', 'The guide is missing its design-system extraction section');
 }
 const sha256 = membersDigest(members), identity = { version: gitCommit ? `git:${gitCommit}` : `content:${sha256.slice(7)}`, sha256 };
 return { identity, sections, text: `# Helpra Design guide\n\nVersion: ${identity.version}\nSHA-256: ${identity.sha256}\n\n${sections.map(section => `## ${section.path}\n\n${section.text}`).join('\n\n')}` };
}
export function createLocalGuide(): () => Promise<GuideBundle> {
 const root = fileURLToPath(new URL('../../skills/helpra-design/', import.meta.url));
 return () => readGuideBundle(root);
}
