import type { Plugin } from 'vite';
import type { Diagnostic, JsonValue } from '../../contracts/common.types.js';
import type { Artboard, EntryPoint } from '../../contracts/project.types.js';
import type { AdapterId, FrameworkId, StyleId } from '../../contracts/render-adapters.js';
import type { InputReference } from '../input-references.types.js';

export type SnapshotKey = string;
// Binary members are read through AssetSpool. Inputs holds only text compile units.
export type Inputs = ReadonlyMap<SnapshotKey, Uint8Array>;

export interface AssetSpool {
 descriptor(key: SnapshotKey): ManifestRef;
 chunks(key: SnapshotKey, signal: AbortSignal): AsyncIterable<Uint8Array>;
}

export type AdapterInputReference =
 | (InputReference & { owner?: SnapshotKey })
 | { value: string; kind: 'sass-import'; owner: SnapshotKey; fromImport: boolean }
 | { value: string; kind: 'style-builtin' | 'compile-type'; owner: SnapshotKey };

export type SourceUnit = Readonly<{ owner: SnapshotKey; text: string }>;
export type Block = Readonly<{
 kind: 'script' | 'template' | 'style';
 lang: string;
 start: number;
 end: number;
 scoped: boolean;
 module: boolean;
}>;

export interface SourceFacts {
 readonly blocks: readonly Block[];
 readonly references: readonly AdapterInputReference[];
 readonly markers: readonly { id: string; offset: number }[];
 readonly imports: readonly { specifier: string; imported: string; local: string; start: number; end: number }[];
 readonly nodes: readonly {
  tag: string;
  start: number;
  end: number;
  parent: number | null;
  attrs: readonly { name: string; value: string | null; start: number }[];
  bindings: readonly string[];
 }[];
 readonly literals: readonly { text: string; start: number; end: number; completeLeft: boolean; completeRight: boolean }[];
 readonly warnings: readonly Diagnostic[];
 readonly partial: boolean;
 readonly styleFacts: readonly {
  owner: SnapshotKey;
  at: number;
  block: number | null;
  directive: 'import' | 'reference' | 'theme' | 'utility' | 'custom-variant' | 'apply' | 'tailwind' | 'plugin' | 'config' | 'source';
  target: string | null;
  literal: boolean;
 }[];
 readonly exports: readonly { name: string; kind: 'named' | 'default' | 'sfc-default'; local: string | null; from: string | null; at: number }[];
 readonly uses: readonly { node: number; local: string; bindingAt: number | null; variant: string | null; variantMode: 'literal' | 'dynamic' | 'absent' }[];
 readonly coverage: { complete: boolean; reasons: readonly string[] };
}

export interface AdapterRegistry<K extends AdapterId, A extends { readonly id: K }> {
 readonly ids: readonly K[];
 require(id: string, enabled: ReadonlySet<AdapterId>): A;
}

export interface EntryPlan {
 readonly outputEntry: SnapshotKey;
 readonly html: string;
 readonly module?: string;
}

export interface FrameworkAdapter {
 readonly id: FrameworkId;
 readonly publicModules: readonly string[];
 readonly extensions: readonly string[];
 inspect(unit: SourceUnit): Promise<SourceFacts>;
 entry(target: ArtboardTarget | DsCaptureTarget, inputs: Inputs): EntryPlan;
 plugins(host: BuildHost): Promise<readonly Plugin[]>;
}

export interface StyleSource extends SourceUnit {
 readonly block: number | null;
 readonly syntax: 'css' | 'scss' | 'indented';
 readonly modules: boolean;
}

export interface StyleResult {
 readonly css: string;
 readonly dependencies: readonly SnapshotKey[];
}

export interface StyleAdapter {
 readonly id: StyleId;
 matches(unit: StyleSource): boolean;
 references(unit: StyleSource): readonly AdapterInputReference[];
 transform(unit: StyleSource, host: BuildHost): Promise<StyleResult>;
}

export interface BuildHost {
 readonly inputs: Inputs;
 readonly plan: SealedPlan;
 readonly evidence: BuildEvidence;
 readonly assets: AssetSpool;
 readonly virtual: VirtualMembers;
 readonly checkBudget: () => void;
}

export interface VirtualMembers {
 issue(owner: SnapshotKey, part: string, language: 'js' | 'ts' | 'css', code: string): string;
 authorize(id: string, importer: string, kind: EdgeKind): string | undefined;
 read(resolvedId: string): string | undefined;
}

export type FrameworkAdapterRegistry = AdapterRegistry<FrameworkId, FrameworkAdapter>;
export type StyleAdapterRegistry = AdapterRegistry<StyleId, StyleAdapter>;

export interface AdapterPlan {
 readonly framework: FrameworkId;
 readonly styles: readonly StyleId[];
 readonly policyVersion: 1 | 2;
}

export type DsCaptureTarget = Readonly<{
 kind: 'system-screenshot';
 systemId: string;
 systemRevision: string;
 section: 'tokens' | 'overview' | 'components';
 component: null | { id: string; source: EntryPoint; exportName: string | null; variantKey: string | null };
 samples: readonly { themeId: string; tokenCssHash: string; props: Record<string, JsonValue> }[];
 extensionCss: null | { key: SnapshotKey; sha256: string };
 assetsHash: string;
 cardDataHash: string;
}>;

export type ArtboardTarget = Readonly<{
 kind: 'artboard';
 artboardId: string;
 entry: EntryPoint;
 scenarioId: string;
 fixture: SnapshotKey | null;
 fixtureHash: string | null;
 themeId: string;
 viewport: { width: number; height: number };
 background: NonNullable<Artboard['background']> | null;
}>;

export type EdgeKind = 'esm' | 'require' | 'type' | 'css-import' | 'composes' | 'asset' | 'html' | 'generated';
export type MemberRef = Readonly<{ locator: string; member: SnapshotKey; digest: string }>;
export type CheckedEdge = Readonly<{
 from: MemberRef;
 request: string;
 kind: EdgeKind;
 conditions: readonly string[];
 format: 'esm' | 'cjs' | 'json' | 'asset' | 'sfc' | 'css' | 'html' | 'type';
 to: MemberRef;
 suffix: string;
 origin: 'source' | 'projection' | 'vendor' | 'tool';
}>;
export type ManifestRef = Readonly<{ member: SnapshotKey; sha256: string; size: number }>;
export type ShellRecipe = Readonly<{
 entryFile: SnapshotKey;
 script: SnapshotKey | null;
 templateVersion: string;
 templateHash: string;
 sdkHash: string;
 tokenCssHash: string;
 themeAliasesHash: string;
 bindingLayoutHash: string;
}>;
export type JobAuthority = Readonly<{
 scopeKey: string;
 subjectKey: string;
 aclVersion: number;
 visibilityVersion: number;
 policyEpoch: number;
 policyFingerprint: string;
 allowed: readonly AdapterId[];
 budgetProfile: string;
}>;

export interface SealedPlan extends AdapterPlan {
 readonly snapshotDigest: string;
 readonly scopeDigest: string;
 readonly candidateDigest: string;
 readonly themeDigest: string;
 readonly graphDigest: string;
 readonly projectionDigest: string;
 readonly target: ArtboardTarget | DsCaptureTarget;
 readonly shell: ShellRecipe;
 readonly targetDigest: string;
 readonly shellDigest: string;
 readonly inventory: ManifestRef;
 readonly evidence: ManifestRef;
 readonly planDigest: string;
}

export type BuildEvidence = Readonly<{
 candidates: readonly string[];
 themeAliases: string;
 componentDirs: readonly string[];
 importSpecifier: string | null;
 edges: readonly CheckedEdge[];
 projections: readonly { owner: string; member: string; hash: string }[];
}>;
