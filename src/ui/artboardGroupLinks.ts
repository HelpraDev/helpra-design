import { artboardLink } from '../shared/artboard-links.js';
import { localized } from './localizedCopy.js';
import type { SceneFrame } from './scene.js';
import { currentLanguage } from './workbenchI18n.js';

export function artboardGroupLinks(base: string, workingCopyId: string, frames: readonly SceneFrame[]) {
  return frames.map(({ artboard, page }) => artboardLink(base, {
    workingCopyId, canvasId: page.canvasId, pageId: page.id, artboardId: artboard.id,
  })).join('\n');
}

export async function copyArtboardGroupLinks(workingCopyId: string, frames: readonly SceneFrame[], notice: (message: string) => void) {
  try {
    await navigator.clipboard.writeText(artboardGroupLinks(location.href, workingCopyId, frames));
    const n = frames.length;
    const word = new Intl.PluralRules('ru').select(n);
    notice(currentLanguage() === 'en' ? `Copied ${n} ${n === 1 ? 'link' : 'links'}`
      : `Скопировано ${n} ${word === 'one' ? 'ссылка' : word === 'few' ? 'ссылки' : 'ссылок'}`);
  } catch {
    notice(localized('Не удалось скопировать ссылки.'));
  }
}
