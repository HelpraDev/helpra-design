import type { CSSProperties } from 'react';
import type { Rect } from '../contracts/common.js';
import { localized } from './localizedCopy.js';
import { currentLanguage } from './workbenchI18n.js';
import './artboard-selection.css';

export function screenCount(count: number): string {
  const language = currentLanguage();
  const category = new Intl.PluralRules(language).select(count);
  const noun = language === 'en' ? (category === 'one' ? 'screen' : 'screens')
    : category === 'one' ? 'макет' : category === 'few' ? 'макета' : 'макетов';
  return `${count} ${noun}`;
}

export function CanvasSelectionOutline({ bounds, zoom, count, marquee }: {
  bounds: Rect; zoom: number; count: number; marquee: boolean;
}) {
  const pad = 12 / zoom;
  const header = 32 / Math.min(zoom, 1);
  const rect = marquee ? bounds : {
    x: bounds.x - pad, y: bounds.y - pad - header,
    width: bounds.width + 2 * pad, height: bounds.height + 2 * pad + header,
  };
  return <div className={marquee ? 'canvas-marquee' : 'canvas-group-bounds'} data-testid={marquee ? 'canvas-marquee' : 'canvas-group-bounds'}
    style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height, '--inverse-zoom': 1 / zoom } as CSSProperties}
    aria-hidden="true">
    <span className="canvas-selection-count">{marquee ? localized('Выбрано: %1', count) : screenCount(count)}</span>
  </div>;
}
