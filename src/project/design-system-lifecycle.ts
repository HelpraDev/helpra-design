import { lstat, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { z } from 'zod';
import { DesignError, type Diagnostic } from '../contracts/common.js';
import type { dsLifecycleSchemas } from '../contracts/design-system-lifecycle.js';
import { dsDocPathSchema } from '../contracts/design-system-themes.js';
import type { System } from '../contracts/system.js';
import { requiresSameRepoUi } from '../contracts/system-ui-library.js';
import { designSystemTreeMembers, membersDigest } from '../publication/digests.js';
import { isRecord } from '../system/token-values.js';
import { assertDesignSystemCss, checkDesignSystemComponents, knownDesignSystemCssTokens, readDesignSystemComponents } from './design-system-components.js';
import { compileSystemFiles, requireValidTokens, stageGeneratedTokens } from './design-system-seed.js';
import { applyTextHunks } from './design-system-documents.js';
import { linkedDesignSystemProjects } from './design-system-theme-edits.js';
import { dsRelativePath, editDesignSystem, managedDirectory, parseSystemJson, readDesignSystem, withDesignSystemLock, DesignSystemFiles } from './design-system-transaction.js';
import { hashBytes, isMissing, readProjectBytes, resolveProjectPath, validateCanonicalDirectory } from './paths.js';
import type { ProjectWorkspace } from './workspace.js';

const componentFile = /^components\/[a-z0-9][a-z0-9-]*\/[a-zA-Z0-9][\w.-]*\.(?:json|md|css|[cm]?[jt]sx?)$/;
const tokenFile = /^tokens\/[\w.-]+\.json$/;

async function validateReferences(files: DesignSystemFiles, system: System): Promise<void> {
  const paths = new Set(files.paths());
  for (const rule of Object.values(system.rules)) {
    if (!paths.has(dsRelativePath(rule.path))) throw new DesignError('missing_reference', 'A required rule document is missing', { path: rule.path });
  }
}

export type RecordSystemUiDependency = (systemId: string, required: boolean | null) => Promise<unknown>;

export async function applyDesignSystemFiles(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_apply_design_system_files>,
  recordUiDependency?: RecordSystemUiDependency) {
  const systems = await managedDirectory(workspace.workspaceRoot, 'systems');
  const { value: _value, ...mutation } = await editDesignSystem(workspace, input, async files => {
    if (files.root !== path.join(systems, input.systemId)) {
      throw new DesignError('forbidden', 'Batch edits are available only in managed design-system storage');
    }
    const seen = new Set<string>();
    for (const change of input.changes) {
      const file = dsRelativePath(change.path);
      const key = file.normalize('NFC').toLowerCase();
      if (seen.has(key) || !['system.json', 'tokens.json', 'tokens.css'].includes(file) &&
        !dsDocPathSchema.safeParse(file).success && !componentFile.test(file) && !tokenFile.test(file)) {
        throw new DesignError('forbidden_path', 'Path is outside the writable design-system source set', { path: file });
      }
      if (file.toLowerCase() === 'readme.md' && 'content' in change && change.content === null) {
        throw new DesignError('forbidden', 'Delete README.md with the explicit document operation');
      }
      seen.add(key);
      const current = await files.text(file);
      if (change.expectedHash !== undefined && change.expectedHash !== (current === undefined ? null : hashBytes(current))) {
        throw new DesignError('file_conflict', 'A design-system file changed before patching', { path: file });
      }
      if ('hunks' in change && current === undefined) throw new DesignError('missing_reference', 'Text hunks require an existing file', { path: file });
      const content = 'content' in change ? change.content : applyTextHunks(current ?? '', change.hunks, 256 * 1024);
      if (content !== null && Buffer.byteLength(content) > 256 * 1024) throw new DesignError('resource_limit', 'A design-system file exceeds 256 KiB', { path: file });
      if (file === 'tokens.css' && content !== null) assertDesignSystemCss(content, file);
      files.set(file, content);
    }
    const system = parseSystemJson(await files.text('system.json') ?? '');
    if (system.id !== files.system.id) throw new DesignError('invalid_input', 'A design-system ID is immutable');
    if (Object.keys(files.system.tokens).some(id => !Object.hasOwn(system.tokens, id))) throw new DesignError('forbidden', 'Remove themes with the theme operation');
    const previous = await readDesignSystemComponents(new DesignSystemFiles(files.root, files.system, [...files.members.values()]));
    const next = new Set([...(await readDesignSystemComponents(files)).values()].map(component => component.id));
    if ([...previous.values()].some(component => !next.has(component.id))) throw new DesignError('forbidden', 'Remove components with the component operation');
    await validateReferences(files, system);
    const build = await compileSystemFiles(files, system);
    requireValidTokens(build);
    const tokenCss = await knownDesignSystemCssTokens(files, Object.values(build.byTheme).flatMap(theme => theme.catalog.map(token => token.cssName)));
    const errors = await checkDesignSystemComponents(files, tokenCss);
    if (errors.length) throw new DesignError('invalid_input', errors[0]?.message ?? 'Component validation failed', { diagnostics: errors });
    stageGeneratedTokens(files, system, build);
    const required = requiresSameRepoUi(system.uiLibrary);
    if (recordUiDependency && required !== requiresSameRepoUi(files.system.uiLibrary)) {
      await recordUiDependency(system.id, null);
      return required;
    }
  }, async required => {
    if (required !== undefined) await recordUiDependency?.(input.systemId, required);
  });
  return mutation;
}

function luminance(value: unknown): number | undefined {
  if (!isRecord(value) || !Array.isArray(value.components) || Number(value.alpha ?? 1) !== 1) return undefined;
  const linear = value.components.map(c => Number(c) <= 0.04045 ? Number(c) / 12.92 : ((Number(c) + 0.055) / 1.055) ** 2.4);
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

export async function validateDesignSystem(workspace: ProjectWorkspace, systemId: string) {
  const files = await readDesignSystem(workspace, systemId);
  const build = await compileSystemFiles(files, files.system);
  const issues: Diagnostic[] = [];
  for (const theme of Object.values(build.byTheme)) {
    issues.push(...theme.diagnostics);
    for (const [text, surface] of [['text', 'background'], ['text', 'panel'], ['primaryText', 'primary']]) {
      const value = (role: string | undefined) => luminance(theme.catalog.find(token => token.path === `semantic.color.${role}`)?.value);
      const foreground = value(text), backdrop = value(surface);
      if (foreground === undefined || backdrop === undefined) {
        if (surface === 'background') issues.push({ code: 'contrast_unavailable', message: `${theme.theme}: Text and background require opaque sRGB values for contrast verification`, severity: 'warning' });
        continue;
      }
      const ratio = (Math.max(foreground, backdrop) + 0.05) / (Math.min(foreground, backdrop) + 0.05);
      if (ratio < 4.5) issues.push({ code: 'contrast_failed', message: `${theme.theme}: ${text}/${surface} contrast is ${ratio.toFixed(2)}:1`, severity: 'error' });
    }
  }
  try {
    await validateReferences(files, files.system);
    issues.push(...await checkDesignSystemComponents(files));
    const contents = new Set(files.paths());
    for (const [filename, component] of await readDesignSystemComponents(files)) {
      if (!contents.has(`${path.posix.dirname(filename)}/preview.html`) && !component.examples.length) {
        issues.push({ code: 'preview_missing', message: `No saved preview example for ${component.name}`, severity: 'warning' });
      }
    }
  } catch (error) {
    if (!(error instanceof DesignError)) throw error;
    issues.push({ code: error.code, message: error.message, severity: 'error' });
  }
  return { contentRevision: files.revision, passed: !issues.some(issue => issue.severity === 'error'), issues };
}

async function trashDirectory(workspace: ProjectWorkspace) {
  return managedDirectory(workspace.workspaceRoot, 'state/trash/systems');
}

export async function archiveDesignSystem(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_archive_design_system>) {
  const entry = (await workspace.listDesignSystems()).find(item => item.systemId === input.systemId);
  if (!entry) throw new DesignError('missing_design_system', 'Unknown design system');
  const systems = await managedDirectory(workspace.workspaceRoot, 'systems');
  if (path.relative(systems, path.dirname(entry.rootPath)) || path.basename(entry.rootPath) !== input.systemId) {
    throw new DesignError('forbidden', 'Only managed design systems can be archived');
  }
  const files = await readDesignSystem(workspace, input.systemId);
  return withDesignSystemLock(workspace, entry.rootPath, async () => {
    const live = (await workspace.listDesignSystems()).find(item => item.systemId === input.systemId);
    const revision = membersDigest(await designSystemTreeMembers(files.root));
    if (live?.rootPath !== files.root || files.revision !== revision || revision !== input.expectedRevision) {
      throw new DesignError('source_conflict', 'Design system changed before archiving');
    }
    const projects = await linkedDesignSystemProjects(workspace, input.systemId);
    if (projects.length) throw new DesignError('source_conflict', 'Detach linked projects before archiving this design system',
      { workingCopyIds: projects.map(({ entry }) => entry.workingCopyId) });
    const archiveId = `system-${randomUUID()}`;
    const destination = await resolveProjectPath(await trashDirectory(workspace), archiveId);
    await rename(files.root, destination);
    try {
      await workspace.removeDesignSystem(input.systemId);
    } catch (error) {
      await rename(destination, files.root);
      throw error;
    }
    workspace.invalidateDesignSystemCache(files.root);
    return { systemId: input.systemId, archiveId, contentRevision: files.revision };
  });
}

export async function purgeDesignSystem(workspace: ProjectWorkspace, input: z.output<typeof dsLifecycleSchemas.design_purge_design_system>) {
  const archive = await resolveProjectPath(await trashDirectory(workspace), input.archiveId);
  if (!/^system-[0-9a-f-]{36}$/.test(input.archiveId) || !await lstat(archive).catch(error => { if (!isMissing(error)) throw error; })) {
    throw new DesignError('missing_reference', 'Design system archive does not exist');
  }
  return withDesignSystemLock(workspace, archive, async () => {
    const root = await validateCanonicalDirectory(archive);
    const members = await designSystemTreeMembers(root);
    const files = new DesignSystemFiles(root, parseSystemJson((await readProjectBytes(root, 'system.json')).toString('utf8')), members);
    if (files.system.id !== input.systemId) throw new DesignError('source_conflict', 'Design system archive identity differs');
    await rm(root, { recursive: true });
    return { ...input, purged: true };
  });
}
