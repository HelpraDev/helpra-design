import { DesignError } from '../contracts/design-error.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { screenPalettePool } from '../contracts/screen-palette.js';
import { defaultScreenConstants } from '../contracts/screen-palette-constants.js';
import { baseScreenPaletteCssTemplate, screenPaletteCssTemplate } from '../contracts/screen-palette-styles.js';
import { renderScreen, screenComponentIds, type ScreenPool, type ScreenRecipe } from '../contracts/screen-recipe.js';
import { nativeWorkspaceParts } from '../contracts/screen-workspace-palette.js';
import { nativeWorkspaceScreenCss } from '../contracts/screen-workspace-styles.js';
import { readScreenConstants } from '../project/screen-definitions.js';
import { legacyBaseScreenPaletteCss, legacyScreenPaletteCss } from './legacy-screen-palette.js';

const legacyDefaultScreenConstants = {
 ...defaultScreenConstants,
 'color.focus-ring.light': '#9d452f',
 'color.focus-ring.dark': '#d98261',
 'size.focus-ring-width': '2px',
};

export async function matchesStandardPublicScreen(reader: SnapshotReader, recipe: ScreenRecipe, html: string): Promise<boolean> {
 const savedConstants = reader.members.has(SCREEN_CONSTANTS_PATH) ? await readScreenConstants(reader) : undefined;
 const ids = [...screenComponentIds(recipe)];
 // Each generation must match the authored markup and stylesheet exactly.
 const templates = [
  { css: screenPaletteCssTemplate, defaults: defaultScreenConstants },
  { css: baseScreenPaletteCssTemplate, defaults: defaultScreenConstants },
  { css: baseScreenPaletteCssTemplate + nativeWorkspaceScreenCss, defaults: defaultScreenConstants, parts: nativeWorkspaceParts },
  { css: legacyScreenPaletteCss, defaults: legacyDefaultScreenConstants, parts: nativeWorkspaceParts },
  { css: legacyBaseScreenPaletteCss, defaults: legacyDefaultScreenConstants, parts: nativeWorkspaceParts },
 ];
 return templates.some(({ css: template, defaults, parts }) => {
  try {
   const css = resolveScreenConstants(template, savedConstants ?? defaults);
   if (css.includes('<')) return false;
   const approved: ScreenPool = { ...screenPalettePool(css), ...parts };
   if (ids.some(id => !Object.hasOwn(approved, id))) return false;
   return renderScreen(recipe, id => approved[id]) === html;
  } catch (error) {
   // A previous registry can lack the token roles added with a newer stylesheet.
   if (error instanceof DesignError && error.code === 'invalid_screen_composition') return false;
   throw error;
  }
 });
}
