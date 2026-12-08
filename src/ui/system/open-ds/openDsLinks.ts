import { OPEN_DS_TOPICS } from './openDsTokenSpecs.js';

export const SKILL_TOPIC = 'sec-skill';

export function resolveOpenDsLink(href: string, source: string, documentTargets: ReadonlyMap<string, string>): string | undefined {
  // Only catalog links resolve within the reader. Everything else stays text or an HTTP(S) link.
  if (/^[\w+.-]+:|^\/\/|[\\\s\p{Cc}]/u.test(href)) return undefined;
  const [file = '', anchor] = href.split('#', 2);
  let member: string;
  try {
    member = decodeURIComponent(new URL(file || '/', `https://design-system.invalid/${source}`).pathname).slice(1).replace(/^design-system\//, '');
  } catch {
    return undefined;
  }
  if (anchor && (!member || /^(?:index\.html|readme\.md)$/i.test(member))) {
    if (documentTargets.has(anchor)) return documentTargets.get(anchor);
    const topic = anchor === 'tokens' || anchor === 'sec-tokens' ? 'colors' : anchor.replace(/^sec-/, '');
    if (topic === 'principles') return 'sec-overview';
    return OPEN_DS_TOPICS.find(item => item.id === `sec-${topic}`)?.id;
  }
  const doc = documentTargets.get(member);
  if (doc) return doc;
  if (/^tokens(?:[./]|$)/i.test(member)) return 'sec-colors';
  if (/^components(?:[./]|$)/i.test(member)) return 'sec-components';
  if (/^assets(?:[./]|$)/i.test(member)) return 'sec-assets';
  if (/^index\.html$/i.test(member)) return 'sec-overview';
  return OPEN_DS_TOPICS.find(item => item.id === `sec-${member.replace(/\/$|\.md$/i, '').toLowerCase()}`)?.id;
}
