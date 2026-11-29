import { DesignError } from './design-error.js';
import { screenDocumentId, screenPalette, screenStylesId } from './screen-palette.js';
import type { ScreenNode, ScreenRecipe } from './screen-recipe.js';

const items = new Map(screenPalette.map(item => [item.id, item]));
const invalidLayout = () => new DesignError('invalid_screen_composition', 'Выберите компонент для области экрана. Текст можно вводить в подпись компонента.');

/** In public screens only the document owns layout and only text slots accept a free-form value. */
export function validatePublicScreenLayout(recipe: ScreenRecipe): void {
  const [doc] = recipe.body;
  if (recipe.body.length !== 1 || !doc || typeof doc === 'string' || doc.use !== screenDocumentId || doc.slots?.length !== 1) {
    throw invalidLayout();
  }
  function children(nodes: ScreenNode[]): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        if (node.trim()) throw invalidLayout();
        continue;
      }
      if (node.use === screenDocumentId || node.use === screenStylesId) throw invalidLayout();
      const definition = items.get(node.use);
      for (const [index, slot] of (node.slots ?? []).entries()) {
        if (definition?.slots[index]?.defaultText === undefined) children(slot);
        else if (!slot.every(item => typeof item === 'string')) throw invalidLayout();
      }
    }
  }
  const content = doc.slots[0];
  if (!content?.some(node => typeof node !== 'string')) throw invalidLayout();
  children(content);
}
