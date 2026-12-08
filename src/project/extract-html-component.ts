import { localComponentDirs } from '../contracts/project-component-dirs.js';
import type { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { extractHtmlComponentSchema, HtmlComponentPlan } from '../contracts/legacy-component.js';
import type { ApplyChangesInput, WorkspaceService } from '../contracts/project.js';
import { compoundSelectors, matchesCompound, tokens } from '../search/query.js';
import { inputReferences } from '../render/input-references.js';
import { readSnapshotTopology } from './snapshot-topology.js';
import { descriptorText } from './format.js';
import { cssFragmentAttr, htmlElements, htmlFragmentAttr } from './html-fragments.js';

export async function extractHtmlComponent(workspace: WorkspaceService, input: z.output<typeof extractHtmlComponentSchema>): Promise<HtmlComponentPlan> {
  const { workingCopyId, operationId, expectedRevision, selector, css, name } = input;
  const reader = await workspace.openSnapshot(workingCopyId, expectedRevision);
  const { manifest, topology } = await readSnapshotTopology(reader);
  const dirs = localComponentDirs(manifest.componentDirs);
  const directory = manifest.defaultComponentDir ?? dirs[0] ?? 'project-components';
  const componentPath = `${directory}/${name}.fragment.html`;
  const stylesheetPath = css ? `${directory}/${name}.fragment.css` : undefined;
  if (reader.members.has(componentPath) || stylesheetPath && reader.members.has(stylesheetPath)) {
    throw new DesignError('file_conflict', 'A component with this name already exists', { path: componentPath });
  }
  if (css && inputReferences('fragment.css', Buffer.from(css)).some(ref => !ref.value.startsWith('#'))) {
    throw new DesignError('invalid_input', 'Stylesheet must be self-contained', { field: 'css', expected: 'inline CSS without imports or asset URLs' });
  }
  const parsed = compoundSelectors(selector);
  const htmlBoards = new Map<string, string[]>();
  for (const { value } of topology.artboards) if (value.entrypoint.kind === 'html') {
    const ids = htmlBoards.get(value.entrypoint.path) ?? [];
    ids.push(value.id);
    htmlBoards.set(value.entrypoint.path, ids);
  }
  const consumers: HtmlComponentPlan['consumers'] = [];
  const changes: ApplyChangesInput['changes'] = [];
  let fragment: string | undefined;
  for (const [path, artboardIds] of htmlBoards) {
    const before = await reader.readFile(path);
    const elements = htmlElements(before.content);
    const replacements: { start: number; end: number; value: string }[] = [];
    let end = -1;
    for (const element of elements) {
      const attrs = new Map(element.attrs.map(({ name, value }) => [name, value]));
      if (!matchesCompound(parsed, element.tagName, attrs, tokens(attrs.get('class')))) continue;
      const loc = element.sourceCodeLocation;
      if (!loc?.endTag || loc.startOffset < end || ['html', 'head', 'body', 'script', 'style', 'template'].includes(element.tagName)) {
        throw new DesignError('invalid_input', 'Selector must match complete, non-overlapping HTML blocks', { field: 'selector' });
      }
      const content = before.content.slice(loc.startOffset, loc.endOffset);
      if (fragment !== undefined && fragment !== content) throw new DesignError('component_mismatch', 'Selected HTML blocks differ', { path });
      fragment = content;
      end = loc.endOffset;
      replacements.push({ start: loc.startOffset, end, value: `<template ${htmlFragmentAttr}="/${componentPath}"></template>` });
    }
    if (!replacements.length) continue;
    consumers.push({ path, artboardIds, occurrences: replacements.length });
    if (css) {
      const styles = elements.filter(node => node.tagName === 'style' && !node.attrs.length && node.sourceCodeLocation?.startTag && node.sourceCodeLocation.endTag
        && before.content.slice(node.sourceCodeLocation.startTag.endOffset, node.sourceCodeLocation.endTag.startOffset) === css);
      const loc = styles[0]?.sourceCodeLocation;
      if (styles.length !== 1 || !loc) throw new DesignError('component_mismatch', 'Each consumer must have exactly one matching style block', { path });
      replacements.push({ start: loc.startOffset, end: loc.endOffset, value: `<style ${cssFragmentAttr}="/${stylesheetPath}"></style>` });
    }
    const content = replacements.sort((a, b) => b.start - a.start).reduce((document, part) =>
      document.slice(0, part.start) + part.value + document.slice(part.end), before.content);
    changes.push({ path, expectedHash: before.hash, content });
  }
  if (!fragment || consumers.reduce((sum, item) => sum + item.occurrences, 0) < 2) {
    throw new DesignError('missing_reference', 'A reusable HTML block must occur at least twice in saved legacy entrypoints');
  }
  if (Buffer.byteLength(fragment) > 256 * 1024 || inputReferences(componentPath, Buffer.from(fragment)).some(ref => !ref.value.startsWith('#'))) {
    throw new DesignError('invalid_input', 'HTML component must be self-contained and at most 256 KiB', { field: 'selector', expected: 'an HTML block without external asset references' });
  }
  const plan = { workingCopyId, contentRevision: expectedRevision, componentPath, stylesheetPath, initializesComponentDirs: !dirs.length, consumers };
  if (input.mode === 'preview') {
    const limit = 3000;
    return { ...plan, preview: { html: fragment.slice(0, limit), css: css?.slice(0, limit), truncated: fragment.length > limit || (css?.length ?? 0) > limit } };
  }
  changes.push({ path: componentPath, content: fragment, expectedHash: null });
  if (stylesheetPath && css) changes.push({ path: stylesheetPath, content: css, expectedHash: null });
  if (!dirs.length) changes.push({ path: 'design.manifest.json', expectedHash: reader.members.get('design.manifest.json')?.hash ?? null,
    content: descriptorText({ ...manifest, componentDirs: [...(manifest.componentDirs ?? []), directory], defaultComponentDir: directory }) });
  const result = await workspace.applyFiles({ workingCopyId, expectedRevision, operationId, changeScope: { kind: 'project' }, changes });
  return { ...plan, contentRevision: result.contentRevision, result };
}
