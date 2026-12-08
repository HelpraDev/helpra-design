import type { Artboard } from '../contracts/project.js';
import { ApiError } from '../ui/ApiError.js';
import { localized } from '../ui/localizedCopy.js';
import { currentLanguage, message } from '../ui/workbenchI18n.js';
import { sandboxArtboardView, sandboxTourViewport } from './previewLocation.js';

export async function sandboxArtboardImage(artboard: Artboard): Promise<HTMLImageElement> {
  const view = sandboxArtboardView(artboard);
  if (view === 'admin' || view === 'empty') throw new ApiError('operation_forbidden', message('sandboxPngTourOnly'));
  if (artboard.viewport.width !== sandboxTourViewport.width || artboard.viewport.height !== sandboxTourViewport.height) {
    throw new ApiError('invalid_input', localized('PNG демо-макета доступен в исходном размере %1 × %2.', sandboxTourViewport.width, sandboxTourViewport.height));
  }
  const image = new Image();
  const theme = artboard.theme === 'light' ? 'light' : 'dark';
  const locale = currentLanguage() === 'ru' ? '-ru' : '';
  image.src = new URL(`./artboard-png/${view}-${theme}${locale}.png`, location.href).href;
  await image.decode();
  if (image.naturalWidth !== 2 * sandboxTourViewport.width || image.naturalHeight !== 2 * sandboxTourViewport.height) {
    throw new ApiError('invalid_input', localized('Не удалось экспортировать PNG'));
  }
  return image;
}
