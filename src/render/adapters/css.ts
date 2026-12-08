import { DesignError } from '../../contracts/common.js';
import { inputReferences } from '../input-references.js';
import type { Plugin } from 'vite';
import type { RuntimeProjection } from './projection.js';
import type { AdapterInputReference, BuildHost, StyleAdapter, StyleResult, StyleSource } from './types.js';

export function isCssModule(unit: StyleSource): boolean {
 return unit.modules || /\.module\.css$/i.test(unit.owner);
}

export function legacyStyleSource(owner: string, text: string): StyleSource {
 return { owner, text, syntax: 'css', block: null, modules: /\.module\.css$/i.test(owner) };
}

/** Validate the registered stylesheet stage before handing it to native Vite CSS. */
export function legacyStylePlugin(adapter: StyleAdapter, projection: RuntimeProjection): Plugin {
 return {
  name: 'helpra-style-' + adapter.id,
  enforce: 'pre',
  transform(code, id) {
   const member = projection.byFile(id);
   if (member?.format !== 'css') return;
   const unit = legacyStyleSource(member.member, code);
   if (unit.modules !== (adapter.id === 'css-modules')) return;
   if (!adapter.matches(unit)) throw new DesignError('unsupported_adapter', 'Stylesheet does not match its registered legacy stage');
   // Discovery and the native stage must see the same stylesheet references.
   const checked = new Set(member.sites.map(({ reference }) => reference.kind + '\0' + reference.value));
   if (adapter.references(unit).some(reference => !checked.has(reference.kind + '\0' + reference.value))) {
    throw new DesignError('unresolved_dependency', 'Stylesheet differs from the checked runtime projection');
   }
  },
 };
}

export function legacyCssReferences(unit: StyleSource): readonly AdapterInputReference[] {
 if (unit.syntax !== 'css') return [];
 // The legacy extractor selects CSS Modules by filename. Inline styles keep their original owner.
 const suffix = isCssModule(unit) ? '.module.css' : '.css';
 const name = unit.owner.toLowerCase().endsWith(suffix) ? unit.owner : unit.owner + suffix;
 return inputReferences(name, new TextEncoder().encode(unit.text)).map(reference => ({ ...reference, owner: unit.owner }));
}

export async function preserveLegacyCss(unit: StyleSource, host: BuildHost): Promise<StyleResult> {
 if (unit.syntax !== 'css') throw new DesignError('unsupported_adapter', 'Expected CSS after preprocessing');
 host.checkBudget();
 const dependencies = new Set<string>();
 for (const { from, to, kind, origin } of host.evidence.edges) {
  if (origin !== 'source' && origin !== 'projection') continue;
  if (from.member === unit.owner && (kind === 'css-import' || kind === 'composes' || kind === 'asset')) {
   dependencies.add(to.member);
  }
 }
 // The core handles emitted CSS and the legacy CSS Modules class map exactly once.
 return { css: unit.text, dependencies: [...dependencies] };
}

export const cssAdapter: StyleAdapter = Object.freeze<StyleAdapter>({
 id: 'css',
 matches: unit => unit.syntax === 'css',
 references: legacyCssReferences,
 transform: preserveLegacyCss,
});
