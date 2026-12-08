import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { artboardSchema } from '../../src/contracts/project.js';

export async function useConstructorArtboard(root: string) {
  const filename = path.join(root, 'canvases/landing/pages/main/artboards/desktop/artboard.json');
  const original = artboardSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  await writeFile(filename, JSON.stringify({ ...original, id: 'constructor' }));
}
