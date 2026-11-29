import type { Artboard } from '../../src/contracts/project.js';
import { RULE_NAMES, type Component, type System } from '../../src/contracts/system.js';

export const system = {
  schemaVersion: 1, id: 'system:main', name: 'Shared system', tokenProfile: 'dtcg-2025.10-core-v1',
  tokens: { foundation: 'design-system/foundation.json', light: 'design-system/light.json', dark: 'design-system/dark.json' },
  requiredRoles: ['color.text', 'space.control'],
  rules: Object.fromEntries(RULE_NAMES.map(name => [name, { path: `design-system/rules/${name}.md`, status: 'ready' }])) as System['rules'],
} satisfies System;
export function tokenFiles(): Record<string, string> {
  const semantic = { semantic: { color: { text: { $type: 'color', $value: '{foundation.color.ink}' } }, space: { control: { $type: 'dimension', $value: '{foundation.space.control}' } } } };
  return {
    [system.tokens.foundation]: JSON.stringify({ foundation: {
      color: { ink: { $type: 'color', $value: { colorSpace: 'srgb', components: [0.1, 0.2, 0.3] } } },
      space: { control: { $type: 'dimension', $value: { value: 12, unit: 'px' } } },
      font: { $type: 'fontFamily', body: { $value: ['Inter', 'sans-serif'] } },
      weight: { $type: 'fontWeight', $value: 'semi-bold' }, count: { $type: 'number', $value: 2 },
      duration: { $type: 'duration', $value: { value: 120, unit: 'ms' } }, easing: { $type: 'cubicBezier', $value: [0.2, -1, 0.3, 2] },
    } }),
    [system.tokens.light]: JSON.stringify(semantic), [system.tokens.dark]: JSON.stringify(semantic),
    ...Object.fromEntries(RULE_NAMES.map(name => [`design-system/rules/${name}.md`, `# ${name}\n\nUse [text](token:semantic.color.text).\n`])),
  };
}
export function component(id: string, path: string, kind: 'html' | 'react', exportName?: string): Component {
  return { schemaVersion: 1, id, name: id, source: { kind, path, ...(exportName ? { exportName } : {}) }, variants: { primary: {}, secondary: {} }, baseComponentIds: [], examples: [], mappingStatus: 'mapped', readme: `components/${id}/README.md` };
}
export function artboard(id: string, entrypoint: string, kind: 'html' | 'react' = 'html'): Artboard {
  return { schemaVersion: 1, id, pageId: 'page:main', name: id, order: 0, position: { x: 0, y: 0 }, viewport: { width: 800, height: 600 }, theme: 'light', entrypoint: { kind, path: entrypoint }, scenario: { id: 'default' } };
}
