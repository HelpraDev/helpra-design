import { expect, type Page } from '@playwright/test';
import sharp from 'sharp';

export async function expectHeaderShadowAboveContent(page: Page, header: string, x: number) {
  const bounds = await page.locator(header).boundingBox();
  if (!bounds) throw new Error('Missing shell header');
  const clip = { x, y: Math.round(bounds.y + bounds.height), width: 48, height: 2 };
  const brightness = async () => {
    const png = await page.screenshot({ clip, animations: 'disabled' });
    const { channels } = await sharp(png).stats();
    return channels.slice(0, 3).reduce((sum, channel) => sum + channel.mean, 0);
  };
  const visible = await brightness();
  const disabled = await page.addStyleTag({ content: `${header} { box-shadow: none !important; }` });
  try { expect(visible).toBeLessThan(await brightness() - 3); }
  finally { await disabled.evaluate(style => { style.parentNode?.removeChild(style); }); }
}
