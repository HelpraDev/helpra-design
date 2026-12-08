import { browserUuid } from '../shared/browser-uuid.js';
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { rectSchema, type Diagnostic } from '../contracts/common.js';
import { renderAnnotationSchema, type CaptureRegionInternalOptions, type RenderAnnotation } from '../contracts/render.js';
import { DEFAULT_DRAWING_STROKE_WIDTH } from '../contracts/review.js';
import { readDocumentSize } from './replay.js';

import { drawingTextContent, drawingTextStyle, drawingThemeColors } from '../review/drawing-text-style.js';
import { DRAWING_CAPTURE_FONT_FAMILY, embedDrawingFonts } from '../review/drawing-fonts.js';

async function readDrawingFonts(): Promise<string> {
 const tokens = new URL(import.meta.resolve('@helpra/ui/tokens.css'));
 const asset = (file: string) => readFile(new URL(file, tokens));
 const [css, latin, cyrillic] = await Promise.all([
  readFile(tokens), asset('fonts/inter-latin-wght-normal.woff2'), asset('fonts/inter-cyrillic-wght-normal.woff2'),
 ]);
 return embedDrawingFonts(css.toString('utf8'), `data:font/woff2;base64,${latin.toString('base64')}`,
  `data:font/woff2;base64,${cyrillic.toString('base64')}`);
}

export function smoothStrokePath(points: readonly { x: number; y: number }[]): string {
  const first = points[0];
  const second = points[1];
  if (!first || !second) return '';
  let d = `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  if (points.length === 2) {
    return `${d} L ${second.x.toFixed(1)} ${second.y.toFixed(1)}`;
  }
  for (let i = 1; i < points.length - 1; i += 1) {
    const curr = points[i];
    const next = points[i + 1];
    if (!curr || !next) continue;
    const midX = (curr.x + next.x) / 2;
    const midY = (curr.y + next.y) / 2;
    d += ` Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${midX.toFixed(1)} ${midY.toFixed(1)}`;
  }
  const last = points[points.length - 1];
  if (!last) return d;
  return `${d} L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
}

/** Adds read-only capture badges; source DOM, live interaction and project files are untouched. */
export async function overlayAnnotations(page: Page, raw: RenderAnnotation[]): Promise<{ annotations: RenderAnnotation[]; warnings: Diagnostic[] }> {
 const bounds = await readDocumentSize(page);
 const warnings: Diagnostic[] = [];
 const annotations: RenderAnnotation[] = [];
 for (const entry of raw) {
  const parsed = renderAnnotationSchema.safeParse(entry);
  const rect = rectSchema.safeParse(entry.rect);
  if (!parsed.success || !rect.success || rect.data.x < 0 || rect.data.y < 0 || rect.data.x + rect.data.width > bounds.width || rect.data.y + rect.data.height > bounds.height) {
   warnings.push({ code: 'annotation_unavailable', severity: 'warning', message: 'An annotation has invalid or out-of-bounds geometry and was omitted.' }); continue;
  }
  annotations.push(parsed.data);
 }
 await page.evaluate(({ entries, id }) => {
  // Top-layer absolute positioning uses the initial containing block, even with a positioned/transformed body.
  const layer = document.createElement('div'); layer.dataset.helpraInternal = ''; layer.popover = 'manual';
  layer.style.cssText = 'all:initial!important;position:absolute!important;inset:auto!important;left:0!important;top:0!important;width:0!important;height:0!important;margin:0!important;padding:0!important;border:0!important;overflow:visible!important;background:transparent!important;pointer-events:none!important;';
  const shadow = layer.attachShadow({ mode: 'closed' });
  layer.id = id;
  const backdrop = document.createElement('style'); backdrop.dataset.helpraInternal = '';
  backdrop.textContent = `#${layer.id}::backdrop{all:initial!important;background:transparent!important;backdrop-filter:none!important;opacity:0!important;pointer-events:none!important;}`;
  document.head.append(backdrop); document.documentElement.append(layer); layer.showPopover();
  for (const entry of entries) {
   const outline = document.createElement('div'); outline.dataset.helpraInternal = '';
   outline.style.cssText = `position:absolute;pointer-events:none;box-sizing:border-box;z-index:2147483647;border:2px solid #dc2626;left:${entry.rect.x}px;top:${entry.rect.y}px;width:${entry.rect.width}px;height:${entry.rect.height}px;`;
   const badge = document.createElement('span'); badge.textContent = entry.label;
   badge.style.cssText = 'position:absolute;left:0;top:0;background:#dc2626;color:#fff;font:700 12px/18px system-ui,sans-serif;padding:0 4px;border-radius:0 0 4px 0;max-width:100%;overflow:hidden;white-space:nowrap;';
   outline.append(badge); shadow.append(outline);
  }
 }, { entries: annotations, id: `helpra-annotation-${browserUuid()}` });
 return { annotations, warnings };
}

/** Renders C02 drawings over a screenshot replay in an isolated closed ShadowDOM top-layer. */
export async function overlayDrawing(
 page: Page,
 { drawingStrokes = [], drawingTexts = [] }: CaptureRegionInternalOptions,
 theme: string,
): Promise<void> {
 if (!drawingStrokes.length && !drawingTexts.length) return;
 const fallback = drawingThemeColors(theme);
 const labels = drawingTexts.map(label => ({
  style: { ...drawingTextStyle(label), fontFamily: DRAWING_CAPTURE_FONT_FAMILY, color: fallback[label.colorToken] },
  text: drawingTextContent(label.text),
 }));
 const fonts = labels.length ? await readDrawingFonts() : '';

 const items = drawingStrokes.map((stroke) => ({
  colorToken: stroke.colorToken,
  strokeWidth: stroke.strokeWidth ?? DEFAULT_DRAWING_STROKE_WIDTH,
  d: smoothStrokePath(stroke.points),
 })).filter((item) => Boolean(item.d));
 await page.evaluate(async ({ entries, labels, fallback, fonts, shadowAlpha, id }) => {
  const width = Math.max(innerWidth, document.documentElement.scrollWidth);
  const height = Math.max(innerHeight, document.documentElement.scrollHeight);
  const rootStyles = getComputedStyle(document.documentElement);
  const layer = document.createElement('div');
  layer.dataset.helpraInternal = '';
  layer.popover = 'manual';
  layer.id = id;
  layer.style.cssText = `all:initial!important;position:absolute!important;inset:auto!important;left:0!important;top:0!important;width:${width}px!important;height:${height}px!important;margin:0!important;padding:0!important;border:0!important;overflow:visible!important;background:transparent!important;pointer-events:none!important;`;
  const shadow = layer.attachShadow({ mode: 'closed' });
  const backdrop = document.createElement('style');
  backdrop.dataset.helpraInternal = '';
  backdrop.textContent = `#${layer.id}::backdrop{all:initial!important;background:transparent!important;backdrop-filter:none!important;opacity:0!important;pointer-events:none!important;}`;
  document.head.append(backdrop);
  document.documentElement.append(layer);
  layer.showPopover();

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.style.cssText = `display:block;width:${width}px;height:${height}px;overflow:visible;pointer-events:none;filter:drop-shadow(0 1px 2px rgba(0,0,0,${shadowAlpha}));`;

  const colorFor = (token: keyof typeof fallback) =>
   rootStyles.getPropertyValue(`--note-label-${token}-dot`).trim() || fallback[token];
  for (const entry of entries) {
   const pathEl = document.createElementNS(ns, 'path');
   pathEl.setAttribute('d', entry.d);
   pathEl.setAttribute('fill', 'none');
   pathEl.setAttribute('stroke', colorFor(entry.colorToken));
   pathEl.setAttribute('stroke-width', String(entry.strokeWidth));
   pathEl.setAttribute('stroke-linecap', 'round');
   pathEl.setAttribute('stroke-linejoin', 'round');
   pathEl.setAttribute('vector-effect', 'non-scaling-stroke');
   svg.append(pathEl);
  }
  shadow.append(svg);
  if (labels.length) {
   const style = document.createElement('style');
   style.dataset.helpraInternal = '';
   style.textContent = fonts;
   document.head.append(style);
   for (const label of labels) {
    const mark = document.createElement('div');
    Object.assign(mark.style, label.style);
    mark.textContent = label.text;
    shadow.append(mark);
   }
   await Promise.all(labels.map(label =>
    document.fonts.load(`${label.style.fontWeight} ${label.style.fontSize} ${label.style.fontFamily}`, label.text)));
  }
 }, { entries: items, labels, fallback, fonts, id: `helpra-drawing-${browserUuid()}`, shadowAlpha: theme === 'dark' ? '0.45' : '0.2' });
}

export async function overlayCommentPins(page: Page, pins: readonly import('../contracts/render.js').CommentPin[]): Promise<void> {
 await page.evaluate((entries) => {
  const layer = document.createElement('div');
  layer.dataset.helpraInternal = '';
  layer.popover = 'manual';
  layer.style.cssText = 'all:initial!important;position:absolute!important;inset:auto!important;left:0!important;top:0!important;width:0!important;height:0!important;margin:0!important;padding:0!important;border:0!important;overflow:visible!important;pointer-events:none!important;';
  const shadow = layer.attachShadow({ mode: 'closed' });
  document.documentElement.append(layer);
  layer.showPopover();
  for (const pin of entries) {
   const mark = document.createElement('span');
   mark.textContent = String(pin.number);
   mark.style.cssText = `position:absolute;left:${pin.x}px;top:${pin.y}px;transform:translate(-50%,-50%);display:grid;place-items:center;min-width:22px;height:22px;padding:0 2px;border-radius:999px;background:#9e5437;color:white;font:700 13px/1 system-ui;`;
   shadow.append(mark);
  }
 }, pins);
}
