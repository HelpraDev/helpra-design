import lucidePackage from 'lucide-react/package.json' with { type: 'json' };
import type { FrameworkId, StyleId } from '../contracts/render-adapters.js';
import { legacyPublicModules } from './adapters/html.js';

export type ModulePolicyProfile = 'legacy' | 'source';
const noModules: readonly string[] = Object.freeze([]);
export const LEGACY_CONTROLLED_MODULES: Readonly<Record<FrameworkId, readonly string[]>> = Object.freeze({
 html: legacyPublicModules, react: legacyPublicModules, vue: noModules, svelte: noModules,
});

const stylingModules = ['clsx', 'tailwind-merge', 'class-variance-authority'] as const;
const radixModules = [
 'dialog', 'popover', 'tooltip', 'dropdown-menu', 'select', 'tabs', 'checkbox', 'switch', 'radio-group', 'accordion',
 'avatar', 'label', 'separator', 'slider', 'progress', 'scroll-area', 'slot', 'alert-dialog', 'hover-card', 'collapsible',
 'toggle', 'toggle-group', 'context-menu', 'menubar', 'navigation-menu', 'toast', 'aspect-ratio',
].map(name => '@radix-ui/react-' + name);

const publicModules: Readonly<Record<FrameworkId, readonly string[]>> = {
 html: legacyPublicModules,
 react: Object.freeze([...legacyPublicModules, ...stylingModules, ...radixModules]),
 vue: Object.freeze(['vue', 'lucide-vue-next', ...stylingModules]),
 svelte: Object.freeze(['svelte', 'svelte/store', 'svelte/transition', 'svelte/animate', 'svelte/easing',
  'svelte/motion', 'svelte/events', 'svelte/reactivity', 'svelte/reactivity/window', 'svelte/attachments',
  'lucide-svelte', ...stylingModules]),
};

// W0-4 can remove this legacy method when the existing Vite entry switches to the scoped guard.
const hasLegacyModule = (specifier: string): boolean => legacyPublicModules.includes(specifier);
export const CONTROLLED_MODULES: Readonly<Record<FrameworkId, readonly string[]>> & {
 readonly has: (specifier: string) => boolean;
} = Object.freeze(Object.defineProperty({ ...publicModules, has: hasLegacyModule }, 'has', { enumerable: false }));

export function getControlledModules(adapter: FrameworkId | StyleId, profile: ModulePolicyProfile = 'legacy'): readonly string[] {
 const table = profile === 'legacy' ? LEGACY_CONTROLLED_MODULES : publicModules;
 switch (adapter) {
  case 'html': case 'react': case 'vue': case 'svelte': return table[adapter];
  default: return noModules;
 }
}

export function isControlledModule(specifier: string, adapter: FrameworkId | StyleId, profile: ModulePolicyProfile = 'legacy'): boolean {
 return getControlledModules(adapter, profile).includes(specifier);
}
export const RENDERER_VERSION = 'helpra-web/0.5.7';
export const CONTROLLED_DEPENDENCIES = { 'lucide-react': lucidePackage.version } as const;
