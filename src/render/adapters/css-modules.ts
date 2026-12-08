import { DesignError } from '../../contracts/common.js';
import { isCssModule, legacyCssReferences, preserveLegacyCss } from './css.js';
import type { StyleAdapter, StyleSource } from './types.js';

const matches = (unit: StyleSource): boolean => unit.syntax === 'css' && isCssModule(unit);

export const cssModulesAdapter: StyleAdapter = Object.freeze<StyleAdapter>({
 id: 'css-modules',
 matches,
 references: unit => matches(unit) ? legacyCssReferences(unit) : [],
 async transform(unit, host) {
  if (!matches(unit)) throw new DesignError('unsupported_adapter', 'Expected a CSS Modules source');
  return preserveLegacyCss(unit, host);
 },
});
