import { describe, expect, it } from 'vitest';
import { renderScreen } from '../../src/contracts/screen-recipe.js';

describe('component composition', () => {
  const pool = new Map([['Card', ['<article>', '</article>']], ['Button', ['<button>', '</button>']]]);
  const render = (body: unknown[]) => renderScreen({ schemaVersion: 1, body }, id => pool.get(id));

  it('reuses the same definition for nested instances with separate labels', () => {
    const buttons = ['Сохранить', 'Отмена'].map(text => ({ use: 'Button', slots: [[text]] }));
    expect(render([{ use: 'Card', slots: [buttons] }])).toBe('<article><button>Сохранить</button><button>Отмена</button></article>');
  });
  it.each([
    [{ use: 'missing' }], [{ use: 'Button' }], [{ use: 'Button', slots: [['<b>']] }],
    [{ use: 'Button', slots: [['ok']], style: {} }], ['screen without a component'],
  ])('rejects invalid compositions', invalid => {
    expect(() => render([invalid])).toThrow();
  });
});
