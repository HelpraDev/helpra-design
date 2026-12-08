import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page, TestInfo } from '@playwright/test';

export async function captureReview(surface: Page | Locator, info: TestInfo, name: string, style?: string) {
  const directory = process.env.HELPRA_UI_REVIEW_SCREENSHOTS;
  if (directory) await mkdir(directory, { recursive: true });
  return surface.screenshot({ path: directory ? join(directory, name) : info.outputPath(name), animations: 'disabled', style });
}
