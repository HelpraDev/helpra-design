import { expect, type Locator } from '@playwright/test';
import sharp from 'sharp';

const copperToken = '--text-copper-card';

export async function measureAuthor(author: Locator, body: Locator, name: string) {
  await expect(author).toBeVisible();
  const bodyColor = await body.evaluate(element => getComputedStyle(element).color);
  const { color, fillColor, tokenColor, foreground, clip } = await author.evaluate((element, token) => {
    const style = getComputedStyle(element);
    const color = style.color;
    const fillColor = style.webkitTextFillColor;
    if (!style.getPropertyValue(token).trim()) throw new Error(`Missing design token ${token}`);
    const probe = document.createElement('span');
    probe.style.color = `var(${token})`;
    element.append(probe);
    const tokenColor = getComputedStyle(probe).color;
    probe.remove();

    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Missing canvas context');
    context.fillStyle = tokenColor;
    context.fillRect(0, 0, 1, 1);
    const foreground = Array.from(context.getImageData(0, 0, 1, 1).data);

    const range = document.createRange();
    range.selectNodeContents(element);
    const bounds = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const x = Math.ceil(Math.max(bounds.left, box.left));
    const y = Math.ceil(Math.max(bounds.top, box.top));
    const clip = {
      x: x + scrollX, y: y + scrollY,
      width: Math.floor(Math.min(bounds.right, box.right)) - x,
      height: Math.floor(Math.min(bounds.bottom, box.bottom)) - y,
    };
    for (let layer: Element | null = element; layer; layer = layer.parentElement) {
      if (getComputedStyle(layer).opacity !== '1') throw new Error('Author text is composited with reduced opacity');
    }
    return { color, fillColor, tokenColor, foreground, clip };
  }, copperToken);
  expect(color, name).toBe(tokenColor);
  expect(color, name).not.toBe(bodyColor);
  expect(foreground[3], name).toBe(255);

  const page = author.page();
  const painted = await rgbPixels(await page.screenshot({ clip }));
  const surface = await rgbPixels(await page.screenshot({
    clip, style: '.comment-author { -webkit-text-fill-color: transparent !important; }',
  }));
  expect(painted.equals(surface), `${name}: No author glyphs were painted`).toBe(false);
  expect(fillColor, name).toBe(tokenColor);

  // Compare solid glyph pixels with the actual background at the same coordinates.
  // Antialiased glyph edges blend into the background and do not represent the ink color.
  let contrast = Infinity;
  let background = '';
  for (let offset = 0; offset < painted.length; offset += 3) {
    const ink = [...painted.subarray(offset, offset + 3)];
    if (!ink.every((channel, index) => channel === foreground[index])) continue;
    const paper = [...surface.subarray(offset, offset + 3)];
    if (ink.every((channel, index) => channel === paper[index])) continue;
    const inkLuminance = luminance(ink);
    const paperLuminance = luminance(paper);
    const ratio = (Math.max(inkLuminance, paperLuminance) + 0.05) /
      (Math.min(inkLuminance, paperLuminance) + 0.05);
    if (ratio < contrast) {
      contrast = ratio;
      background = `rgb(${paper.join(', ')})`;
    }
  }
  expect(Number.isFinite(contrast), `${name}: No solid glyph pixels match ${tokenColor}`).toBe(true);
  expect(contrast, `${name}: ${color} on ${background}`).toBeGreaterThanOrEqual(4.5);
  return { name, author: color, body: bodyColor, background, contrast };
}

function rgbPixels(screenshot: Buffer) {
  return sharp(screenshot).removeAlpha().raw().toBuffer();
}

export async function measureAuthorStates(author: Locator, body: Locator, trigger: Locator, name: string) {
  const { mouse } = author.page();
  await mouse.move(0, 0);
  const resting = await measureAuthor(author, body, name);
  await trigger.hover();
  const hovered = await measureAuthor(author, body, `${name} hover`);
  const pressed = await measurePressedAuthor(author, body, trigger, name);
  return [resting, hovered, pressed];
}

export async function measurePressedAuthor(author: Locator, body: Locator, trigger: Locator, name: string, dragHandle = false) {
  const { mouse } = author.page();
  await trigger.hover();
  await mouse.down();
  try {
    await expect.poll(() => trigger.evaluate(element => element.matches(':active'))).toBe(true);
    return await measureAuthor(author, body, `${name} active`);
  } finally {
    // Release outside a button to avoid activating it, or in place on a drag handle.
    if (!dragHandle) await mouse.move(0, 0);
    await mouse.up();
  }
}

function luminance(rgb: number[]): number {
  const [red, green, blue] = rgb.map(value => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  if (red === undefined || green === undefined || blue === undefined) throw new Error('Missing RGB channels');
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
