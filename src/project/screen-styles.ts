import type { SnapshotReader } from '../contracts/project-read.types.js';
import { CSS_TEMPLATE_SUFFIX, parseScreenStylesheet, resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { DesignError } from '../contracts/design-error.js';
import { readScreenConstants, readScreenJson } from './screen-definitions.js';
import { hashBytes } from './paths.js';

export function isScreenStylesheetTemplate(path: string): boolean { return path.endsWith('.css' + CSS_TEMPLATE_SUFFIX); }

/** Check the saved CSS against its token template at the same revision. */
export async function verifyScreenStylesheet(reader: SnapshotReader, path: string): Promise<void> {
  const templatePath = path + CSS_TEMPLATE_SUFFIX;
  const [constants, input] = await Promise.all([readScreenConstants(reader), readScreenJson(reader, templatePath)]);
  const css = resolveScreenConstants(parseScreenStylesheet(input), constants);
  if (reader.members.get(path)?.hash !== hashBytes(css)) {
    throw new DesignError('screen_output_mismatch', 'Стили расходятся с общими константами. Пересоберите стили проекта.', { path });
  }
}

export async function changedStylesheets(
  previous: SnapshotReader, next: SnapshotReader, changed: Set<string>,
): Promise<void> {
  for (const { path } of next.record.files) {
    if (!isScreenStylesheetTemplate(path)) continue;
    const css = path.slice(0, -CSS_TEMPLATE_SUFFIX.length);
    if (changed.has(path) || changed.has(css) || changed.has(SCREEN_CONSTANTS_PATH)) await verifyScreenStylesheet(next, css);
  }
  for (const path of changed) {
    if (isScreenStylesheetTemplate(path) && previous.members.has(path) && !next.members.has(path)
        && next.members.has(path.slice(0, -CSS_TEMPLATE_SUFFIX.length))) {
      throw new DesignError('invalid_screen_composition', 'Для таблицы стилей требуется источник с константами.', { path });
    }
  }
}
