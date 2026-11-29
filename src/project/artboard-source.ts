import path from 'node:path';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import type { ApplyChangesInput, Artboard, Manifest } from '../contracts/project.js';
import { DesignError } from '../contracts/common.js';
import { hashBytes, jsonText } from './paths.js';
import { screenRecipePath } from './screen-definitions.js';

type Change = ApplyChangesInput['changes'][number];
export const emptySketchHtml = '<!doctype html>\n<html><head><meta charset="utf-8"></head><body data-empty-artboard="true"></body></html>\n';
const emptyRecipe = jsonText({ schemaVersion: 1, body: [] });
const sketchHash = hashBytes(emptySketchHtml), recipeHash = hashBytes(emptyRecipe);
export function isEmptySketchRecipe(reader: SnapshotReader, entrypoint: string): boolean {
  return reader.members.get(screenRecipePath(entrypoint))?.hash === recipeHash;
}
export function isEmptySketch(reader: SnapshotReader, entrypoint: string): boolean {
  return reader.members.get(entrypoint)?.hash === sketchHash && isEmptySketchRecipe(reader, entrypoint);
}

function screenPath(manifest: Manifest, id: string): string {
  if (!manifest.sourceRoots.includes(sketchSourceRoot)) manifest.sourceRoots.push(sketchSourceRoot);
  return `${sketchSourceRoot}/screens/${id}.html`;
}

export const sketchSourceRoot = 'src';

export function emptyArtboardSource(manifest: Manifest, id: string): { entrypoint: Artboard['entrypoint']; changes: Change[] } {
  const filename = screenPath(manifest, id);
  return {
    entrypoint: { kind: 'html', path: filename },
    changes: [
      { path: filename, content: emptySketchHtml, expectedHash: null },
      { path: screenRecipePath(filename), content: emptyRecipe, expectedHash: null },
    ],
  };
}

const urlAttributes = new Set(['src', 'href', 'poster', 'srcset']);

function escapeUrlAttribute(value: string, quote: string): string {
  const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  if (quote === '"') return escaped.replaceAll('"', '&quot;');
  if (quote === "'") return escaped.replaceAll("'", '&#39;');
  return escaped.replaceAll('"', '&quot;').replace(/['\t\n\f\r \x60]/g, char => '&#' + char.charCodeAt(0) + ';');
}

function rebaseHtmlAttributes(html: string, rebase: (url: string) => string): string {
  const nodes: DefaultTreeAdapterTypes.Node[] = [parse(html, { sourceCodeLocationInfo: true })];
  const edits = new Map<number, { end: number; replacement: string }>();
  for (const node of nodes) {
    if ('childNodes' in node) for (const child of node.childNodes) nodes.push(child);
    if ('content' in node) nodes.push(node.content);
    if (!('tagName' in node)) continue;
    for (const { name, prefix, value } of node.attrs) {
      if (prefix || !urlAttributes.has(name)) continue;
      const location = node.sourceCodeLocation?.attrs?.[name];
      if (!location) continue;
      const raw = html.slice(location.startOffset, location.endOffset);
      const assignment = /^[^=]+=\s*/.exec(raw)?.[0];
      if (!assignment) continue;
      if (name === 'srcset' && value.includes('data:')) continue;
      const next = name === 'srcset'
        ? value.split(',').map(item => item.replace(/^(\s*)(\S+)/, (_, space: string, url: string) => space + rebase(url))).join(',')
        : rebase(value);
      if (next === value) continue;
      const delimiter = raw[assignment.length];
      const quote = delimiter === '"' || delimiter === "'" ? delimiter : '';
      edits.set(location.startOffset, { end: location.endOffset, replacement: assignment + quote + escapeUrlAttribute(next, quote) + quote });
    }
  }
  let result = '', cursor = 0;
  for (const [start, { end, replacement }] of [...edits].sort(([a], [b]) => a - b)) {
    result += html.slice(cursor, start) + replacement;
    cursor = end;
  }
  return result + html.slice(cursor);
}

export function rebaseScreenHtml(html: string, from: string, to: string): string {
  if (from === to) return html;
  const rebase = (url: string) => {
    if (!url || /^(?:[a-z][a-z0-9+.-]*:|[/?#])/i.test(url)) return url;
    const suffixStart = url.search(/[?#]/);
    const source = suffixStart === -1 ? url : url.slice(0, suffixStart);
    const suffix = suffixStart === -1 ? '' : url.slice(suffixStart);
    const target = path.posix.relative(to, path.posix.join(from, source)) + suffix;
    return target.startsWith('.') ? target : './' + target;
  };
  return rebaseHtmlAttributes(html, rebase)
    .replace(/(url\(\s*|@import\s+)(["']?)([^"'()\s]+)\2(?=\s*\)|["';\s])/gi,
      (_, start: string, quote: string, url: string) => start + quote + rebase(url) + quote)
    .replace(/((?:\b(?:from|import)\s+|\bimport\s*\(\s*))(["'])(\.{1,2}\/[^"']+)\2/g,
      (_, start: string, quote: string, url: string) => start + quote + rebase(url) + quote);
}

export async function forkArtboardSource(manifest: Manifest, reader: SnapshotReader, board: Artboard, id: string) {
  const filename = screenPath(manifest, id);
  const { path: original, kind, exportName } = board.entrypoint;
  const source = await reader.readFile(original);
  const recipe = screenRecipePath(original);
  const changes: Change[] = [];
  const entrypoint = { kind: 'html' as const, path: filename };
  if (kind === 'html') {
    const from = board.recipeSourceDirectory ?? path.posix.dirname(original);
    const to = path.posix.dirname(filename);
    const content = rebaseScreenHtml(source.content, path.posix.dirname(original), to);
    const hasRecipe = reader.members.has(recipe);
    if (hasRecipe) changes.push({ path: screenRecipePath(filename), expectedHash: null, content: (await reader.readFile(recipe)).content });
    changes.push({ path: filename, content, expectedHash: null });
    return { entrypoint, changes, recipeSourceDirectory: hasRecipe && from !== to ? from : undefined };
  }

  const extension = path.posix.extname(original);
  if (!/^[.][cm]?[jt]sx?$/.test(extension)) throw new DesignError('invalid_input', 'Unsupported React source extension');
  const modulePath = path.posix.join(path.posix.dirname(original), id + extension);
  const specifier = path.posix.relative(path.posix.dirname(filename), modulePath);
  const importPath = JSON.stringify(specifier.startsWith('.') ? specifier : './' + specifier);
  const bootstrap = `import React from 'react';import{createRoot}from'react-dom/client';import*as entry from ${importPath};const root=createRoot(document.getElementById('root'));const draw=(props)=>root.render(React.createElement(entry[${JSON.stringify(exportName ?? 'default')}],{...window.__HELPRA_SCENARIO__.fixture,...props,scenario:window.__HELPRA_SCENARIO__.id}));draw({});addEventListener('helpra-scenario-props',event=>draw(event.detail));`;
  changes.push(
    { path: modulePath, content: source.content, expectedHash: null },
    { path: filename, content: `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module">${bootstrap}</script></body></html>`, expectedHash: null },
  );
  return { entrypoint, changes, recipeSourceDirectory: undefined };
}
