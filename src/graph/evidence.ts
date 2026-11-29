import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { GraphEvidence } from '../contracts/graph.types.js';

type Element = DefaultTreeAdapterMap['element'];
function elements(source: string): Element[] {
 const pending: DefaultTreeAdapterMap['node'][] = [parse(source, { sourceCodeLocationInfo: true })], result: Element[] = [];
 while (pending.length) { const node = pending.pop(); if (!node) break; if ('tagName' in node) result.push(node); if ('childNodes' in node) pending.push(...node.childNodes); if ('content' in node) pending.push(node.content); }
 return result;
}
export function jsonPointer(value: unknown, pointer: string): unknown {
 if (!pointer) return value;
 if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer)) throw new DesignError('graph_invalid', 'Evidence JSON pointer is invalid');
 let current = value;
 for (const encoded of pointer.slice(1).split('/')) {
  const key = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
  if (Array.isArray(current) && !/^(?:0|[1-9][0-9]*)$/.test(key)) throw new DesignError('graph_invalid', 'Evidence JSON array pointer is invalid');
  if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) throw new DesignError('graph_invalid', 'Evidence JSON pointer does not exist');
  current = Reflect.get(current, key) as unknown;
 }
 return current;
}
function selectorMatches(element: Element, selector: string): boolean {
 const match = /^(?:([A-Za-z][A-Za-z0-9-]*))?(?:#([A-Za-z0-9_-]+)|\[([A-Za-z_:][A-Za-z0-9_:.-]*)(?:="([^"\\]*)")?\])$/.exec(selector);
 if (!match) throw new DesignError('graph_invalid', 'Evidence selector is unsupported');
 const [, tag, id, attribute, value] = match;
 if (tag && tag.toLowerCase() !== element.tagName) return false;
 return id !== undefined ? element.attrs.some(item => item.name === 'id' && item.value === id) : element.attrs.some(item => item.name === attribute && (value === undefined || value === item.value));
}
export function evidenceValidator(reader: SnapshotReader) {
 const texts = new Map<string, Promise<string>>(), html = new Map<string, Element[]>();
 const text = (path: string): Promise<string> => { let value = texts.get(path); if (!value) { value = reader.readFile(path).then(file => file.content); texts.set(path, value); } return value; };
 const document = async (path: string): Promise<Element[]> => { let value = html.get(path); if (!value) { value = elements(await text(path)); html.set(path, value); } return value; };
 const locate = async (evidence: GraphEvidence): Promise<unknown> => {
  const source = await text(evidence.path);
  if (evidence.jsonPointer !== undefined) {
   let json: unknown; try { json = JSON.parse(source) as unknown; } catch { throw new DesignError('graph_invalid', 'Evidence pointer requires valid JSON'); }
   return jsonPointer(json, evidence.jsonPointer);
  }
  if (evidence.line !== undefined) { if (evidence.line > source.split('\n').length) throw new DesignError('graph_invalid', 'Evidence line does not exist'); return undefined; }
  if (!evidence.selector || !(await document(evidence.path)).filter(element => selectorMatches(element, evidence.selector ?? '')).length) throw new DesignError('graph_invalid', 'Evidence selector does not exist');
  if ((await document(evidence.path)).filter(element => selectorMatches(element, evidence.selector ?? '')).length !== 1) throw new DesignError('graph_invalid', 'Evidence selector is not unique');
  return undefined;
 };
 return { locate, document };
}
