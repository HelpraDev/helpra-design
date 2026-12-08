import type { Page } from '@playwright/test';
import type { WorkspaceEvent } from '../../src/contracts/project.types.js';

type ReviewEvent = Pick<Extract<WorkspaceEvent, { type: 'review_changed' }>, 'action' | 'threadId'> & { thread?: unknown };
type SourceEvent = Pick<Extract<WorkspaceEvent, { type: 'project-changed' }>,
  'type' | 'contentRevision' | 'changedPaths' | 'verifiedPreviousRevision'>;

export async function controlReviewEvents(page: Page, workingCopyId: string) {
  await page.addInitScript(copyId => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href, location.href);
      if (url.pathname !== '/api/events' || !url.searchParams.getAll('workingCopyIds').includes(copyId)) return fetch(input, init);
      const encoder = new TextEncoder();
      let receive: EventListener;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          receive = event => {
            if (event instanceof CustomEvent) controller.enqueue(encoder.encode('data: ' + JSON.stringify(event.detail) + '\n\n'));
          };
          window.addEventListener('test-review-event', receive);
          document.documentElement.setAttribute('data-test-review-stream', '');
        },
        cancel() {
          window.removeEventListener('test-review-event', receive);
          document.documentElement.removeAttribute('data-test-review-stream');
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
  }, workingCopyId);
  return (event: ReviewEvent | SourceEvent) =>
    page.evaluate(detail => window.dispatchEvent(new CustomEvent('test-review-event', { detail })),
      { workingCopyId, ...('type' in event ? event : { type: 'review_changed', ...event }) });
}
