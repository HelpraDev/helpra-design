import { z } from 'zod';
import { DesignError, relativePathSchema } from './common.js';
import type { EntryPoint } from './project.types.js';
import type { RenderRecord } from './render.js';

export const FRAMEWORK_IDS = Object.freeze(['html', 'react', 'vue', 'svelte'] as const);
export const STYLE_IDS = Object.freeze(['css', 'css-modules', 'sass', 'tailwind'] as const);
export const ADAPTER_IDS = Object.freeze([...FRAMEWORK_IDS, ...STYLE_IDS] as const);
export type FrameworkId = typeof FRAMEWORK_IDS[number];
export type StyleId = typeof STYLE_IDS[number];
export type AdapterId = typeof ADAPTER_IDS[number];

export const STYLE_STAGE_ORDER = Object.freeze(['sass', 'tailwind', 'css-modules', 'css'] as const);
export const WAVE0_ENABLED_ADAPTERS: readonly AdapterId[] = Object.freeze(['html', 'react', 'css', 'css-modules']);

export const frameworkSchema = z.enum(FRAMEWORK_IDS);
export const styleIdSchema = z.enum(STYLE_IDS);
export const adapterIdSchema = z.enum(ADAPTER_IDS);
export const capabilitySchema = z.strictObject({
 enabledAdapters: z.array(adapterIdSchema).max(8).refine(ids => new Set(ids).size === ids.length),
});

export function orderStyleStages(styles: Iterable<StyleId>): readonly StyleId[] {
 const active = new Set(styles);
 return STYLE_STAGE_ORDER.filter(style => active.has(style));
}

export type AdapterEntryPoint = EntryPoint | {
 kind: 'vue' | 'svelte';
 path: string;
 exportName?: 'default';
};

export const renderEntryModule = '__helpra-entry.js';

// Keep this browser-safe rule in parity with the legacy isForbiddenSourcePath.
const privateSourceName = /^(?:node_modules|credentials?(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$/i;
const privateSourceLabel = /(?:^|[._-])(?:secrets?|credentials?|private[-_]?key)(?:[._-]|$)/i;
const privateFileExtension = /\.(?:pem|key|p12|pfx|keystore)$/i;
// Render keys are literal names; a URL-encoded alias cannot select a second member.
const renderMemberSchema = relativePathSchema.refine(path =>
 !path.includes('%') && !privateFileExtension.test(path) &&
 path.split('/').every(part => !part.startsWith('.') && !privateSourceName.test(part) && !privateSourceLabel.test(part)),
 'Expected a public render member');

export function planArtboardOutput(entry: AdapterEntryPoint): string {
 if (!renderMemberSchema.safeParse(entry.path).success) throw new DesignError('invalid_input', 'Invalid artboard entry path');
 switch (entry.kind) {
  case 'html':
   return entry.path;
  case 'react':
   if (entry.exportName !== undefined && !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(entry.exportName)) {
    throw new DesignError('invalid_input', 'Invalid React export name');
   }
   return 'index.html';
  case 'vue':
  case 'svelte':
   if (!entry.path.toLowerCase().endsWith('.' + entry.kind) || (entry.exportName !== undefined && entry.exportName !== 'default')) {
    throw new DesignError('invalid_input', 'SFC entry must use the framework extension and default export');
   }
   return 'index.html';
  default:
   throw new DesignError('unsupported_adapter', 'Unsupported artboard framework');
 }
}

export function planDsOutput(target: {
 readonly kind: 'system-screenshot';
 readonly component: { readonly source: AdapterEntryPoint } | null;
}): string {
 if (target.component && !renderMemberSchema.safeParse(target.component.source.path).success) {
  throw new DesignError('invalid_input', 'Invalid design-system capture source path');
 }
 return '__helpra-system-capture.html';
}

export type PreviewOutputSelection = Readonly<
 | { root: string; storage: 'generation'; generation: string }
 | { root: string; storage: 'legacy-output' }
>;

export type SourcedPreviewOutput = Readonly<{
 root: string;
 entryFile: string;
 files: readonly string[];
 renderId?: string;
 dependencyDigest?: string;
}> & Readonly<
 | { manifestSource: 'replay'; manifestRoot: string }
 | { manifestSource: 'legacy-output' }
>;

const generationDirectory = /^output\.g-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Classify a root already selected by the server through the output pointer. */
export function selectPreviewOutput(renderId: string, root: string): PreviewOutputSelection {
 const parts = root.split(/[/\\]/);
 const parent = parts.at(-2);
 if (parts.at(-1) === 'output') {
  if (parent === renderId) return { root, storage: 'legacy-output' };
  if (parts.at(-3) === renderId && parent && generationDirectory.test(parent)) {
   return { root, storage: 'generation', generation: parent };
  }
 }
 throw new DesignError('render_not_found', 'Invalid preview output location');
}

/**
 * Server use only. Compare the validated manifest and its provenance with the pinned location.
 * Saved preview URLs use the literal local member before browser URL encoding.
 */
export function observedEntry(
 record: Pick<RenderRecord, 'renderId' | 'dependencyDigest' | 'previewUrl'>,
 output: SourcedPreviewOutput,
 selected: PreviewOutputSelection,
): string {
 const location = selectPreviewOutput(record.renderId, output.root);
 if (location.root !== selected.root || location.storage !== selected.storage ||
     (location.storage === 'generation' && selected.storage === 'generation' && location.generation !== selected.generation)) {
  throw new DesignError('render_not_found', 'Preview manifest belongs to a different output location');
 }
 const matchesSource = output.manifestSource === 'replay'
  ? output.manifestRoot === selected.root
  : output.manifestSource === 'legacy-output' && location.storage === 'legacy-output';
 if (!matchesSource) throw new DesignError('render_not_found', 'Preview manifest was not read from the selected output');

 const legacyIdentity = location.storage === 'legacy-output' &&
  output.renderId === undefined && output.dependencyDigest === undefined;
 const matchesRecord = output.renderId === record.renderId && output.dependencyDigest === record.dependencyDigest;
 if (!legacyIdentity && !matchesRecord) {
  throw new DesignError('render_not_found', 'Preview manifest belongs to a different render');
 }
 const prefix = `/renders/${record.renderId}/`;
 const savedPath = record.previewUrl === undefined
  ? prefix + 'index.html'
  : /^https?:\/\/[^/?#@\\\s]+(\/[^?#]*)$/.exec(record.previewUrl)?.[1];
 if (savedPath !== prefix + output.entryFile ||
     !renderMemberSchema.safeParse(output.entryFile).success || !output.files.includes(output.entryFile)) {
  throw new DesignError('render_not_found', 'Saved preview entry is missing from its manifest');
 }
 return output.entryFile;
}
