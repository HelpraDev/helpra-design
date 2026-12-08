import type { System } from '../contracts/system.js';
import { DesignError } from '../contracts/design-error.js';
import { designSystemTreeMembers } from '../publication/digests.js';
import { validateBrowserConfiguration } from '../system/browser-config.js';
import { checkDesignSystemComponents } from './design-system-components.js';
import { compileSystemFiles, requireValidTokens } from './design-system-seed.js';
import { DesignSystemFiles, dsRelativePath } from './design-system-transaction.js';
import { validateDesignSystemRoot } from './design-systems.js';

export async function validateStagedSystem(root: string, external: boolean, reference?: System['uiLibrary']) {
  const { system } = await validateDesignSystemRoot(root);
  const descriptor = { ...system, uiLibrary: reference ?? system.uiLibrary };
  const files = new DesignSystemFiles(root, descriptor, await designSystemTreeMembers(root));
  for (const rule of Object.values(system.rules)) {
    if (!await files.text(dsRelativePath(rule.path))) {
      throw new DesignError('missing_reference', 'A required rule document is missing.', { path: rule.path });
    }
  }
  requireValidTokens(await compileSystemFiles(files, descriptor));
  const errors = await checkDesignSystemComponents(files);
  if (errors.length) throw new DesignError('invalid_input', errors[0]?.message ?? 'Component validation failed.', { diagnostics: errors });
  await validateBrowserConfiguration(root, descriptor, { mode: external ? 'external' : 'local' });
}
