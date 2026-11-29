import { parse, parseFragment, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5';

function child(parent: Tree.ParentNode, tag: string): Tree.Element {
 const element = parent.childNodes.find((node): node is Tree.Element => 'tagName' in node && node.tagName === tag);
 if (!element) throw new Error('HTML parser did not create a document head');
 return element;
}

export function injectPreviewHead(source: string, content: string): string {
 const document = parse(source, { sourceCodeLocationInfo: true });
 const html = child(document, 'html'), head = child(html, 'head');
 const end = head.sourceCodeLocation?.startTag?.endOffset;
 if (end !== undefined && html.sourceCodeLocation?.startTag) return source.slice(0, end) + content + source.slice(end);
 // With omitted tags, the parser owns the head/body boundary (including leading metadata).
 const needsCharset = !html.sourceCodeLocation && !head.childNodes.some(node => 'tagName' in node && node.tagName === 'meta' && node.attrs.some(attr => attr.name === 'charset'));
 const fragment = parseFragment(head, content + (needsCharset ? '<meta charset="utf-8">' : ''), {});
 head.childNodes.unshift(...fragment.childNodes);
 const implicitDocument = !html.sourceCodeLocation && !document.childNodes.some(node => node.nodeName === '#documentType');
 return (implicitDocument ? '<!doctype html>' : '') + serialize(document);
}

export function ownedHeadScript(document: Tree.Document): Tree.Element | undefined {
 const head = child(child(document, 'html'), 'head');
 return head.childNodes.find((node): node is Tree.Element => 'tagName' in node && node.tagName === 'script' && node.attrs.some(attr => attr.name === 'data-helpra-sdk'));
}

export function refreshPreviewSdk(source: string, script: string): string {
 const document = parse(source, { sourceCodeLocationInfo: true });
 const owned = ownedHeadScript(document);
 const location = owned?.sourceCodeLocation;
 if (!location?.startTag || !location.endTag) return source;
 return source.slice(0, location.startTag.endOffset) + script + source.slice(location.endTag.startOffset);
}
