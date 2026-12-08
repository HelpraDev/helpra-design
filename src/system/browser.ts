import { DesignError } from '../contracts/common.js';
import type { WorkspaceService } from '../contracts/project.js';
import type { SystemBrowserInput, SystemBrowserResult } from '../contracts/system-browser.types.js';
import type { ProjectWorkspace } from '../project/workspace.js';
import type { SystemArtifacts } from '../render/system-artifacts.js';
import { systemPreviewRuntime } from '../render/system-preview.js';
import { readStandaloneDesignSystemBrowserSource, readSystemBrowserSource } from './browser-source.js';

type BrowserSource = Awaited<ReturnType<typeof readSystemBrowserSource>>;

async function respondBrowse(source: BrowserSource, artifacts: SystemArtifacts, selector: SystemBrowserInput['browser'], previewOrigin: string): Promise<SystemBrowserResult> {
 const identity = { projectId: source.projectId, workingCopyId: source.workingCopyId, contentRevision: source.contentRevision, systemDigest: source.systemDigest };
 if (selector.kind === 'catalog') return { ...identity, browser: source.catalog };
 if (selector.kind === 'file') {
  const file = source.catalog.files.find(file => file.path === selector.path);
  if (!file) throw new DesignError('forbidden_path', 'File is outside saved system inventory');
  const saved = await artifacts.ensure(source), resource = await artifacts.file(saved, file.path.slice('design-system/'.length));
  let text: string | undefined;
  if (file.text && file.size <= 1024 * 1024) { const bytes = await source.reader.readBytes(file.path); try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* Non-UTF8 source remains available as exact downloadable bytes. */ } }
  return { ...identity, browser: { kind: 'file', file, resource, ...(text === undefined ? {} : { text }) } };
 }
 const preview = source.catalog.previews.find(preview => preview.id === selector.previewId);
 if (!preview) throw new DesignError('missing_reference', 'Unknown saved system preview');
 systemPreviewRuntime(source.catalog);
 const saved = await artifacts.ensure(source);
 const encoded = preview.id.split('/').map(encodeURIComponent).join('/');
 return { ...identity, browser: { kind: 'preview', preview: { ...preview, theme: selector.theme, url: `${previewOrigin}/system-previews/${saved.capability}/${selector.theme}/${encoded}` } } };
}

export async function browseSystem(workspace: WorkspaceService, artifacts: SystemArtifacts, input: SystemBrowserInput, previewOrigin: string): Promise<SystemBrowserResult> {
 const source = await readSystemBrowserSource(workspace, input.workingCopyId, input.contentRevision);
 return respondBrowse(source, artifacts, input.browser, previewOrigin);
}

export async function browseStandaloneDesignSystem(workspace: ProjectWorkspace, artifacts: SystemArtifacts, input: { systemId: string; browser: SystemBrowserInput['browser'] }, previewOrigin: string): Promise<SystemBrowserResult> {
 const validated = await workspace.resolveRegisteredDesignSystem(input.systemId, input.browser.kind === 'catalog');
 const source = await readStandaloneDesignSystemBrowserSource(validated.rootPath, validated.system);
 return respondBrowse(source, artifacts, input.browser, previewOrigin);
}
