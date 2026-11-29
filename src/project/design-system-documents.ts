import path from 'node:path';
import { DesignError } from '../contracts/common.js';
import type { DesignSystemDocument, DesignSystemOverview, dsLifecycleSchemas, dsTextHunkSchema } from '../contracts/design-system-lifecycle.js';
import { dsDocPathSchema } from '../contracts/design-system-themes.js';
import type { z } from 'zod';
import { editDesignSystem, readDesignSystem, type DesignSystemFiles } from './design-system-transaction.js';
import { hashBytes, jsonText } from './paths.js';
import type { ProjectWorkspace } from './workspace.js';

const isReadme = (file: string) => file.toLowerCase() === 'readme.md';
const topLevelDocs = ['README.md', 'calm-style.md', 'patterns.md', 'rules/owner-canon.md', 'INTEGRATION.md', 'widget.md'];
const MAX_DOCUMENT_BYTES = 256 * 1024;

export function applyTextHunks(content: string, hunks: z.infer<typeof dsTextHunkSchema>[], maxBytes: number): string {
  for (const hunk of hunks) {
    const first = content.indexOf(hunk.oldText);
    if (first < 0 || !hunk.replaceAll && first !== content.lastIndexOf(hunk.oldText)) {
      throw new DesignError('patch_conflict', 'Text hunk must match exactly once unless replaceAll is enabled');
    }
    content = hunk.replaceAll ? content.replaceAll(hunk.oldText, () => hunk.newText) :
      content.slice(0, first) + hunk.newText + content.slice(first + hunk.oldText.length);
    if (Buffer.byteLength(content) > maxBytes) throw new DesignError('resource_limit', 'Document is too large');
  }
  return content;
}

function documentPaths(files: DesignSystemFiles): string[] {
  const available = new Set(files.paths().filter(file => dsDocPathSchema.safeParse(file).success));
  const preferred = [...topLevelDocs.slice(0, 1), ...files.system.docsOrder ?? [], ...topLevelDocs.slice(1)];
  const ranked = new Map([...new Set(preferred)].map((file, index) => [file, index]));
  return [...available].sort((a, b) => Number(isReadme(b)) - Number(isReadme(a)) ||
    (ranked.get(a) ?? Infinity) - (ranked.get(b) ?? Infinity) || a.localeCompare(b, 'en'));
}

function markdownHeadings(markdown: string): DesignSystemDocument['headings'] {
  const headings: DesignSystemDocument['headings'] = [];
  let fence: string | undefined;
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && line.trim() === marker) fence = undefined;
      continue;
    }
    if (fence) continue;
    const found = /^ {0,3}(#{1,6})[\t ]+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (found?.[1] && found[2]) headings.push({ level: found[1].length, title: found[2].trim(), line: index + 1 });
  }
  return headings;
}

async function getDocument(files: DesignSystemFiles, docPath: string, order: number): Promise<DesignSystemDocument> {
  const member = files.members.get(docPath);
  if (!files.changes.has(docPath) && member && member.size > MAX_DOCUMENT_BYTES) {
    throw new DesignError('resource_limit', 'Markdown document exceeds 256 KiB', { docPath });
  }
  const markdown = await files.text(docPath);
  if (markdown === undefined) throw new DesignError('missing_reference', 'Markdown document does not exist', { docPath });
  const headings = markdownHeadings(markdown);
  return { docPath, markdown, headings, order, sha256: hashBytes(markdown), byteLength: Buffer.byteLength(markdown),
    category: docPath.startsWith('rules/') ? 'rules' : docPath.startsWith('docs/') ? 'docs' : 'overview',
    title: headings.find(heading => heading.level === 1)?.title ?? headings[0]?.title ?? path.posix.basename(docPath, '.md'),
    summary: markdown.split(/\r?\n/).find(line => /^\s*[\p{L}\p{N}]/u.test(line))?.trim().slice(0, 300) ?? '',
    isDefaultOverview: isReadme(docPath),
  };
}

export async function readDesignSystemOverview(workspace: ProjectWorkspace, systemId: string): Promise<DesignSystemOverview> {
  const files = await readDesignSystem(workspace, systemId);
  const docs = await Promise.all(documentPaths(files).map((file, order) => getDocument(files, file, order)));
  return { contentRevision: files.revision, docs };
}

export async function listDesignSystemDocs(workspace: ProjectWorkspace, systemId: string) {
  const { contentRevision, docs } = await readDesignSystemOverview(workspace, systemId);
  return { contentRevision, docs: docs.map(({ markdown: _markdown, headings: _headings, ...metadata }) => metadata) };
}

export async function getDesignSystemDoc(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_get_ds_doc>) {
  const files = await readDesignSystem(workspace, input.systemId);
  const order = documentPaths(files).indexOf(input.docPath);
  if (order === -1) throw new DesignError('missing_reference', 'Markdown document does not exist');
  return { ...await getDocument(files, input.docPath, order), contentRevision: files.revision };
}

function checkHash(current: string | undefined, expectedSha256: string | null | undefined): void {
  if (expectedSha256 !== undefined && expectedSha256 !== (current === undefined ? null : hashBytes(current))) {
    throw new DesignError('file_conflict', 'Markdown file changed before editing');
  }
}

export async function upsertDesignSystemDoc(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_upsert_ds_doc>) {
  const { value: doc, ...mutation } = await editDesignSystem(workspace, input, async files => {
    const current = await files.text(input.docPath);
    checkHash(current, input.expectedSha256);
    if ('hunks' in input && current === undefined) throw new DesignError('missing_reference', 'Text hunks require an existing Markdown document');
    const markdown = 'markdown' in input ? input.markdown : applyTextHunks(current ?? '', input.hunks, MAX_DOCUMENT_BYTES);
    if (Buffer.byteLength(markdown) > MAX_DOCUMENT_BYTES) throw new DesignError('resource_limit', 'Markdown document exceeds 256 KiB');
    let order = documentPaths(files).indexOf(input.docPath);
    files.set(input.docPath, markdown);
    if (input.order !== undefined && !isReadme(input.docPath)) {
      const hasReadme = Number(documentPaths(files).some(isReadme));
      const docsOrder = documentPaths(files).filter(file => !isReadme(file) && file !== input.docPath);
      docsOrder.splice(Math.max(0, input.order - hasReadme), 0, input.docPath);
      files.set('system.json', jsonText({ ...files.system, docsOrder }));
      order = docsOrder.indexOf(input.docPath) + hasReadme;
    }
    return getDocument(files, input.docPath, order < 0 ? documentPaths(files).indexOf(input.docPath) : order);
  });
  return { ...mutation, doc };
}

export async function deleteDesignSystemDoc(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_delete_ds_doc>) {
  const { value: _value, ...mutation } = await editDesignSystem(workspace, input, async files => {
    if (isReadme(input.docPath) && !input.allowDeleteReadme) throw new DesignError('forbidden', 'Pass allowDeleteReadme to delete the overview');
    if (Object.values(files.system.rules).some(rule => rule.path === `design-system/${input.docPath}` || rule.path === input.docPath)) {
      throw new DesignError('source_conflict', 'A declared system rule still references this document');
    }
    const current = await files.text(input.docPath);
    checkHash(current, input.expectedSha256);
    if (current === undefined) throw new DesignError('missing_reference', 'Markdown document does not exist');
    files.set(input.docPath, null);
    if (files.system.docsOrder?.includes(input.docPath)) {
      files.set('system.json', jsonText({ ...files.system, docsOrder: files.system.docsOrder.filter(file => file !== input.docPath) }));
    }
  });
  return mutation;
}
