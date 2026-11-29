import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { hashBytes } from '../project/paths.js';
import { resolveInputReference } from './input-references.js';

// The catalog readiness script, Conversations and Live Home are the reviewed
// legacy scripts. A changed or unrecognized script may own the sidebar itself.
const reviewedScripts = new Set([
 'sha256:331e134ff3937c3bed9e82e6be6bded2e2d3afe14f0828211ecb5515225f7fe2',
 'sha256:67c3e2202cd5b389d9eb487b6ce20f8940271f842cc62e98b24a9f172826f0ed',
 'sha256:b49e14caca10ffd8efd80e38aad140d69be218acd53c07c58361957194be508e',
 'sha256:801acdec9ab6de99df208fd643181e5b22abeb0f000bb18d194d25f46acfaf6e',
 'sha256:f111ed564b46a7cb426fecdb732a6471a27e771331a56b57a8445fc2d78bfc67',
]);

export function permitsArchiveWorkspaceNavigation(file: string, html: string, inputs: ReadonlyMap<string, Uint8Array>): boolean {
 function eligible(node: Tree.Node): boolean {
  if ('attrs' in node) {
   if (node.attrs.some(({ name }) => name.startsWith('on'))) return false;
   if (node.tagName === 'script') {
    const attribute = (name: string) => node.attrs.find(attr => attr.name === name)?.value;
    const src = attribute('src'), type = attribute('type') ?? '';
    if (!src) return /^(?:application\/json|application\/ld\+json)$/i.test(type);
    const member = resolveInputReference(file, { value: src, kind: type === 'module' ? 'module' : 'asset' }, inputs);
    const source = member && inputs.get(member);
    return Boolean(source && reviewedScripts.has(hashBytes(source)));
   }
  }
  return (!('childNodes' in node) || node.childNodes.every(eligible)) && (!('content' in node) || eligible(node.content));
 }
 return eligible(parse(html));
}
