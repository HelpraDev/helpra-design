import { DesignError } from '../contracts/design-error.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';
import { resolveScreenConstants, SCREEN_CONSTANTS_PATH } from '../contracts/screen-constants.js';
import { screenPalettePool } from '../contracts/screen-palette.js';
import { defaultScreenConstants } from '../contracts/screen-palette-constants.js';
import { baseScreenPaletteCssTemplate, screenPaletteCssTemplate } from '../contracts/screen-palette-styles.js';
import { renderScreen, screenComponentIds, type ScreenRecipe } from '../contracts/screen-recipe.js';
import { readScreenConstants } from '../project/screen-definitions.js';

export async function matchesStandardPublicScreen(reader: SnapshotReader, recipe: ScreenRecipe, html: string): Promise<boolean> {
 const constants = reader.members.has(SCREEN_CONSTANTS_PATH) ? await readScreenConstants(reader) : defaultScreenConstants;
 const ids = [...screenComponentIds(recipe)];
 // Previously seeded documents retain their original, equally trusted stylesheet.
 return [screenPaletteCssTemplate, baseScreenPaletteCssTemplate].some(template => {
  try {
   const css = resolveScreenConstants(template, constants);
   if (css.includes('<')) return false;
   const approved = screenPalettePool(css);
   if (ids.some(id => !Object.hasOwn(approved, id))) return false;
   return renderScreen(recipe, id => approved[id]) === html;
  } catch (error) {
   // A previous registry can lack the token roles added with a newer stylesheet.
   if (error instanceof DesignError && error.code === 'invalid_screen_composition') return false;
   throw error;
  }
 });
}
