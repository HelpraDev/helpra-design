import { browserUuid } from '../shared/browser-uuid.js';
import { PREVIEW_PROTOCOL, previewEventSchema, type PreviewCaptureRequest, type PreviewCommand, type PreviewEvent, type RenderRecord } from '../contracts/render.js';
import { isScopedPreview } from '../contracts/external-access.js';

type DismissHint = (shownAt: number) => void;
let previewCount = 0;
let lastEditorInput = 0;
let currentHint: { shownAt: number; dismiss: DismissHint } | undefined;

function onEditorInput(event: Event): void {
 lastEditorInput = Math.max(lastEditorInput, performance.timeOrigin + event.timeStamp);
 if (!currentHint || currentHint.shownAt > lastEditorInput) return;
 currentHint.dismiss(currentHint.shownAt);
 currentHint = undefined;
}

function onTransitionDismissKey(event: KeyboardEvent) {
 if (event.key === 'Escape') onEditorInput(event);
}

function onEditorPointerOut(event: PointerEvent) {
 if (!event.relatedTarget && (event.clientX < 0 || event.clientY < 0 ||
    event.clientX >= innerWidth || event.clientY >= innerHeight)) onEditorInput(event);
}

function trackTransitionHint(dismiss: DismissHint) {
 // A cross-origin iframe may send neither a pointer exit nor a parent iframe event.
 // Compare input times so a queued show cannot survive a move already seen by the editor.
 if (previewCount++ === 0) {
  for (const type of ['pointermove', 'pointerdown', 'wheel']) {
   window.addEventListener(type, onEditorInput, { capture: true, passive: true });
  }
  window.addEventListener('blur', onEditorInput);
  window.addEventListener('pointerout', onEditorPointerOut, true);
  window.addEventListener('keydown', onTransitionDismissKey, true);
 }
 return {
  shown(shownAt: number) {
   if (shownAt > performance.timeOrigin + performance.now() + 1) return;
   if (shownAt <= lastEditorInput || (currentHint && shownAt < currentHint.shownAt)) {
    dismiss(shownAt);
    return;
   }
   if (currentHint && currentHint.dismiss !== dismiss) currentHint.dismiss(currentHint.shownAt);
   currentHint = { shownAt, dismiss };
  },
  dispose() {
   if (currentHint?.dismiss === dismiss) currentHint = undefined;
   if (--previewCount !== 0) return;
   for (const type of ['pointermove', 'pointerdown', 'wheel']) window.removeEventListener(type, onEditorInput, true);
   window.removeEventListener('blur', onEditorInput);
   window.removeEventListener('pointerout', onEditorPointerOut, true);
   window.removeEventListener('keydown', onTransitionDismissKey, true);
   lastEditorInput = 0;
  },
 };
}

/** The source window, exact origin, render and nonce all bind this listener to one iframe. */
export type CaptureLivePreview = (rect: PreviewCaptureRequest['rect'], scale: PreviewCaptureRequest['scale'], signal: AbortSignal) => Promise<Blob | null | undefined>;

async function validCapturePng(png: Blob): Promise<boolean> {
 const header = new DataView(await png.slice(0, 24).arrayBuffer());
 if (header.byteLength !== 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) return false;
 const width = header.getUint32(16), height = header.getUint32(20);
 return width > 0 && height > 0 && width <= 2048 && height <= 2048;
}

export function createPreviewBridge(iframe: HTMLIFrameElement, record: RenderRecord, onEvent: (event: PreviewEvent) => void,
 opaqueSandbox = false, readTree = () => true) {
 if (!record.previewUrl) throw new Error('Preview unavailable');
 const preview = new URL(record.previewUrl);
 const privateChannel = isScopedPreview(record.previewUrl);
 const origin = opaqueSandbox || privateChannel ? 'null' : preview.origin;
 let port: MessagePort | undefined;
 const backlog: Array<Pick<PreviewCommand, 'type' | 'payload'>> = [];
 let inspectMode: Pick<PreviewCommand, 'type' | 'payload'> | undefined;
 let hovering = false;
 const captures = new Map<string, { finish: (png: Blob | null) => void; cancel: () => void }>();
 const identity = { protocol: PREVIEW_PROTOCOL, version: 1, channelId: record.channelId, renderId: record.renderId };
 const post = (command: Pick<PreviewCommand, 'type' | 'payload'>) => {
  const value = { ...identity, ...command };
  if (!privateChannel) iframe.contentWindow?.postMessage(value, opaqueSandbox ? '*' : origin);
  else if (port) port.postMessage(value);
  else if (backlog.length < 32) backlog.push(command);
 };
 const transitionHint = trackTransitionHint(shownAt => post({ type: 'dismiss-transition-hint', payload: { shownAt } }));
 // Tree selection can leave keyboard focus in the editor. Reapply its current inspect
 // mode to end the preview's transient hover without moving focus or changing selection.
 const releaseAlt = (event: KeyboardEvent) => {
  if (event.key === 'Alt' && inspectMode && hovering) {
   hovering = false;
   post(inspectMode);
  }
 };
 const receive = (value: unknown): void => {
  // Discard messages from a retired render before validating potentially large trees.
  if (typeof value !== 'object' || value === null || !('renderId' in value) || value.renderId !== record.renderId || !('channelId' in value) || value.channelId !== record.channelId) return;
  if ('type' in value && value.type === 'tree' && !readTree()) return;
  const parsed = previewEventSchema.safeParse(value);
  if (!parsed.success) return;
  if (parsed.data.type === 'preview-capture') {
   captures.get(parsed.data.payload.requestId)?.finish(parsed.data.payload.png);
   return;
  }
  if (parsed.data.type === 'transition-hint-shown') {
   transitionHint.shown(parsed.data.payload.shownAt);
   return;
  }
  if (parsed.data.type === 'spacing-hover') hovering = parsed.data.payload.hoveredId !== null;
  onEvent(parsed.data);
 };
 const listen = (event: MessageEvent<unknown>): void => {
  if (event.origin !== origin || event.source !== iframe.contentWindow) return;
  if (!privateChannel) { receive(event.data); return; }
  const data = event.data;
  if (!data || typeof data !== 'object' || !('type' in data) || data.type !== 'preview-hello' ||
      !('protocol' in data) || data.protocol !== PREVIEW_PROTOCOL ||
      !('channelId' in data) || data.channelId !== record.channelId || !('renderId' in data) || data.renderId !== record.renderId) return;
  const channel = new MessageChannel();
  port?.close();
  port = channel.port1;
  port.onmessage = (message: MessageEvent<unknown>) => receive(message.data);
  iframe.contentWindow?.postMessage({ ...identity, type: 'connect-port' }, '*', [channel.port2]);
  for (const command of backlog.splice(0)) post(command);
 };
 window.addEventListener('message', listen);
 window.addEventListener('keyup', releaseAlt, true);
 const capture: CaptureLivePreview = (rect, scale, signal) => {
  signal.throwIfAborted();
  if (!iframe.isConnected || (privateChannel && !port)) return Promise.resolve(undefined);
  return new Promise<Blob | null | undefined>((resolve, reject) => {
   const requestId = browserUuid();
   const timeout = window.setTimeout(cancel, 5000);
   function finish(png?: Blob | null) {
    window.clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
    captures.delete(requestId);
    if (signal.aborted) reject(signal.reason);
    else resolve(png);
   }
   function cancel() {
    try { post({ type: 'cancel-preview-capture', payload: { requestId } }); }
    catch { /* A retired preview can no longer receive the cancellation. */ }
    finish();
   }
   signal.addEventListener('abort', cancel, { once: true });
   captures.set(requestId, { finish, cancel });
   try { post({ type: 'capture-preview', payload: { requestId, rect, scale } }); }
   catch { finish(null); }
  }).then(async png => {
   if (!png) return png;
   const valid = await validCapturePng(png);
   signal.throwIfAborted();
   return valid ? png : null;
  });
 };
 return {
  capture,
  send(command: Pick<PreviewCommand, 'type' | 'payload'>) {
   if (command.type === 'mode') {
    inspectMode = command.payload !== null && 'mode' in command.payload && command.payload.mode === 'inspect' ? command : undefined;
    hovering = false;
   }
   post(command);
  },
  dispose() {
   for (const request of captures.values()) request.cancel();
   transitionHint.dispose(); port?.close(); window.removeEventListener('message', listen); window.removeEventListener('keyup', releaseAlt, true);
  },
 };
}
