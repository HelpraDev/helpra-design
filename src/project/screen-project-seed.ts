import { SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { defaultScreenConstants, seededScreenPool } from '../contracts/screen-palette-seed.js';
import { screenFontStylesName } from '../contracts/screen-palette.js';
import { RULE_NAMES } from '../contracts/system.js';
import { demoRuleGuidance, helpraTokenFiles } from './demo-design.js';
import { atomicProjectWrite, jsonText } from './paths.js';
import { publicScreenPoolPath } from './screen-definitions.js';
import { screenFontStyles } from './screen-fonts.js';

export async function seedScreenProject(root: string, options: { externalDesignSystem?: boolean } = {}): Promise<void> {
  const files: Record<string, unknown> = {
    [SCREEN_CONSTANTS_PATH]: defaultScreenConstants,
    [publicScreenPoolPath]: seededScreenPool,
  };
  if (!options.externalDesignSystem) {
    const rules = Object.fromEntries(RULE_NAMES.map(name => [name, { path: `design-system/rules/${name}.md`, status: 'draft' }]));
    const system = {
      schemaVersion: 1,
      id: 'system-helpra',
      name: 'Helpra',
      tokenProfile: 'dtcg-2025.10-core-v1',
      tokens: {
        foundation: 'design-system/tokens/foundation.tokens.json',
        light: 'design-system/tokens/semantic.light.tokens.json',
        dark: 'design-system/tokens/semantic.dark.tokens.json',
      },
      requiredRoles: ['color.text', 'color.background', 'color.primary', 'color.primaryText', 'color.border'],
      rules,
    };
    Object.assign(files, helpraTokenFiles, { 'design-system/system.json': system });
  }
  for (const [file, value] of Object.entries(files)) await atomicProjectWrite(root, file, jsonText(value));
  if (!options.externalDesignSystem) {
    for (const name of RULE_NAMES) {
      const guidance = demoRuleGuidance[name] ?? 'Use semantic tokens and the shared component library.';
      await atomicProjectWrite(root, `design-system/rules/${name}.md`, `# ${name}\n\nStatus: draft\n\n${guidance}\n`);
    }
  }
  await atomicProjectWrite(root, `src/screens/${screenFontStylesName}`, await screenFontStyles());
}
