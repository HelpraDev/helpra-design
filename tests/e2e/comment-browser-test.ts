import type { ConsoleMessage, Response } from '@playwright/test';
import { expect, test as base } from './fixture.js';

export const test = base.extend<{ expectHttpResourceError: (response: Response) => void }>({
  expectHttpResourceError: [async ({ page, design }, use) => {
    const consoleErrors: ConsoleMessage[] = [];
    const pageErrors: string[] = [];
    const expectedResourceErrors: Response[] = [];
    const rejectedRequests: Promise<unknown>[] = [];
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message);
    });
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('response', response => {
      if (response.status() >= 400 && response.url().startsWith(design.controlOrigin + '/api/')) {
        rejectedRequests.push(response.json().catch(() => undefined));
      }
    });
    await use(response => expectedResourceErrors.push(response));
    const unexpected = consoleErrors.filter(message => {
      const index = expectedResourceErrors.findIndex(response =>
        message.location().url === response.url() &&
        message.text().startsWith(`Failed to load resource: the server responded with a status of ${response.status()} (`));
      if (index < 0) return true;
      expectedResourceErrors.splice(index, 1);
      return false;
    }).map(message => `${message.text()} (${message.location().url})`);
    const rejectionDetails = unexpected.length ? ' ' + JSON.stringify(await Promise.all(rejectedRequests)) : '';
    expect(unexpected, 'Chromium console errors' + rejectionDetails).toEqual([]);
    expect(pageErrors, 'Chromium uncaught exceptions at ' + design.controlOrigin).toEqual([]);
  }, { auto: true }],
});
