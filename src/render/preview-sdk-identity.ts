import { Script } from 'node:vm';
import { parse } from 'parse5';
import { parse as parseScript, type Program } from 'acorn';
import type { RenderRecord } from '../contracts/render.js';
import { ownedHeadScript } from './html-head.js';

/** Read the authored preview SDK's literal identity without evaluating JavaScript. */
export function verifiesPreviewSdk(bytes: Buffer, record: RenderRecord): boolean {
 let html: string;
 try { html = new TextDecoder('utf8', { fatal: true }).decode(bytes); } catch { return false; }
 const script = ownedHeadScript(parse(html, { sourceCodeLocationInfo: true }));
 const end = script?.sourceCodeLocation?.endTag;
 if (!end || !/^<\/script\s*>$/i.test(html.slice(end.startOffset, end.endOffset))) return false;
 if (!script || script.attrs.some(({ name }) => name === 'src' || name === 'type')) return false;
 const source = script.childNodes.map(child => 'value' in child ? child.value : '').join('');
 if (!source.startsWith('(()=>{const __name=')) return false;
 let program: Program;
 try {
  new Script(source);
  program = parseScript(source, { ecmaVersion: 'latest' });
 } catch { return false; }
 const top = program.body[0];
 if (program.body.length !== 1 || top?.type !== 'ExpressionStatement' || top.expression.type !== 'CallExpression') return false;
 const wrapper = top.expression.callee;
 if (wrapper.type !== 'ArrowFunctionExpression' || wrapper.body.type !== 'BlockStatement') return false;
 const statement = wrapper.body.body.find(node => node.type === 'ExpressionStatement' &&
  node.expression.type === 'CallExpression' && node.expression.callee.type === 'FunctionExpression');
 if (statement?.type !== 'ExpressionStatement' || statement.expression.type !== 'CallExpression') return false;
 const { callee, arguments: args } = statement.expression;
 const config = args[0];
 if (callee.type !== 'FunctionExpression' || callee.id?.name !== 'installRuntime' || config?.type !== 'ObjectExpression') return false;
 try { JSON.parse(source.slice(config.start, config.end)); } catch { return false; }
 const identity = new Map<string, string>();
 for (const property of config.properties) {
  if (property.type !== 'Property' || property.key.type !== 'Literal' || typeof property.key.value !== 'string') return false;
  const key = property.key.value;
  if (key !== 'renderId' && key !== 'channelId') continue;
  if (identity.has(key) || property.value.type !== 'Literal' || typeof property.value.value !== 'string') return false;
  identity.set(key, property.value.value);
 }
 return identity.get('renderId') === record.renderId && identity.get('channelId') === record.channelId;
}
