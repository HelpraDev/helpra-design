import { editorEventFrameLimit, editorHeartbeatMs } from '../contracts/external-editor-events.js';

const eventBytes = new TextEncoder();

export async function readEventStream(body: ReadableStream<Uint8Array>, signal: AbortSignal,
  receive: (data: unknown) => void, heartbeat?: boolean): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let buffered = '';
  try {
    while (!signal.aborted) {
      if (heartbeat) timer = setTimeout(cancel, editorHeartbeatMs * 2.5);
      const chunk = await reader.read();
      clearTimeout(timer);
      if (chunk.done) return;
      buffered += decoder.decode(chunk.value, { stream: true });
      const events = buffered.split(/\r?\n\r?\n/);
      buffered = events.pop() ?? '';
      if (heartbeat && eventBytes.encode(buffered).byteLength >= editorEventFrameLimit) throw new Error('Event stream message exceeded its limit');
      for (const event of events) {
        if (heartbeat && eventBytes.encode(event).byteLength >= editorEventFrameLimit) throw new Error('Event stream message exceeded its limit');
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart());
        if (!data.length) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(data.join('\n')) as unknown; } catch { /* Ignore an invalid frame. */ }
        receive(parsed);
      }
    }
  } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); cancel(); reader.releaseLock(); }
}
