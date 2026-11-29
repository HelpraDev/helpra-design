import { screenPalettePool } from './screen-palette.js';
import { screenPaletteCssTemplate } from './screen-palette-styles.js';

export { defaultScreenConstants } from './screen-palette-constants.js';

export const seededScreenPool = screenPalettePool(screenPaletteCssTemplate);
