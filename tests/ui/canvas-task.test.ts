import { describe, expect, it } from 'vitest';
import { canvasTaskRequestSchema } from '../../src/contracts/canvas-task.js';
import { formatCommentMarkdown } from '../../src/service/agent/comment-markdown.js';
import type { AgentCommentDispatchPayload } from '../../src/embed/types.js';
import { artboardLink } from '../../src/shared/artboard-links.js';

const request = { operationId: '7cffaf3c-37e5-41aa-9611-2f363c77665d', expectedRevision: 'sha256:' + 'a'.repeat(64),
  artboardIds: ['home', 'mobile'], text: ' Check the rail. ', destination: { providerId: 'orca', instanceId: 'orca', targetRef: 'chat' } };

describe('canvas task delivery', () => {
  it('validates unique screens, useful instructions, and supported agent routes', () => {
    expect(canvasTaskRequestSchema.parse(request).text).toBe('Check the rail.');
    expect(canvasTaskRequestSchema.safeParse({ ...request, artboardIds: ['home'] }).success).toBe(true);
    expect(canvasTaskRequestSchema.safeParse({ ...request, artboardIds: ['home', 'home'] }).success).toBe(false);
    expect(canvasTaskRequestSchema.safeParse({ ...request, text: '  ' }).success).toBe(false);
    expect(canvasTaskRequestSchema.safeParse({ ...request, destination: { ...request.destination, providerId: 'webhook' } }).success).toBe(false);
  });

  it('formats one compact instruction with authoritative screen links and file paths', () => {
    const first = { artboardId: 'home', name: 'Home', canvasId: 'main', pageId: 'welcome' };
    const second = { artboardId: 'mobile', name: 'Home Mobile', canvasId: 'main', pageId: 'compact' };
    const payload: AgentCommentDispatchPayload = {
      schemaVersion: 1, dispatchId: 'dsp_' + 'a'.repeat(32), host: 'local-cli', targetAgentId: 'chat',
      project: { projectId: 'product', workingCopyId: 'copy', name: 'Product', contentRevision: request.expectedRevision },
      artboard: { ...first, viewport: { width: 100, height: 100 }, theme: 'dark', isEmptySketch: false, isReference: false },
      comment: { threadId: 'task', threadVersion: 1, text: 'Check the rail.\nMatch the two themes.', anchor: {}, hasPencilDrawing: false,
        attachments: [{ attachmentId: 'attachment', fileName: 'image.png', mimeType: 'image/png', url: 'https://example.test/upload',
          resourceUri: 'helpra-design://resources/image', dataBase64: 'ZW5jb2RlZA==' }] },
      deepLink: 'https://example.test/?workingCopyId=copy&canvasId=main&pageId=welcome&artboardId=home#previous',
      canvasTask: { screens: [first, second] },
    };
    const markdown = formatCommentMarkdown(payload, ['`/tmp/fixture/image.png`']);
    expect(markdown).toBe([
      '**Helpra Design · Canvas task**', '> Check the rail.', '> Match the two themes.', '',
      '- `Home` · `home` · <https://example.test/?workingCopyId=copy&canvasId=main&pageId=welcome&artboardId=home>',
      '- `Home Mobile` · `mobile` · <https://example.test/?workingCopyId=copy&canvasId=main&pageId=compact&artboardId=mobile>',
      '', 'Files: `/tmp/fixture/image.png`',
    ].join('\n'));
  });

  it('creates plain deep links with only the four encoded canvas identifiers', () => {
    const link = artboardLink('https://example.test/?token=previous&threadId=unrelated#old', {
      workingCopyId: 'demo:rc', canvasId: 'app', pageId: 'inbox', artboardId: 'overview',
    });
    expect(link).toBe('https://example.test/?workingCopyId=demo%3Arc&canvasId=app&pageId=inbox&artboardId=overview');
  });
});
