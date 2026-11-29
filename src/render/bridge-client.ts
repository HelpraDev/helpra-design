import { PREVIEW_PROTOCOL, previewEventSchema, type PreviewCommand, type PreviewEvent, type RenderRecord } from '../contracts/render.js';

/** The source window, exact origin, render and nonce all bind this listener to one iframe. */
export function createPreviewBridge(iframe: HTMLIFrameElement, record: RenderRecord, onEvent: (event: PreviewEvent) => void, opaqueSandbox = false): { send(command: Pick<PreviewCommand, 'type' | 'payload'>): void; dispose(): void } {
 if (!record.previewUrl) throw new Error('Preview unavailable');
 const origin = opaqueSandbox ? 'null' : new URL(record.previewUrl).origin;
 let inspecting = false, hovering = false;
 const post = (command: Pick<PreviewCommand, 'type' | 'payload'>) => iframe.contentWindow?.postMessage({
  protocol: PREVIEW_PROTOCOL, version: 1, channelId: record.channelId, renderId: record.renderId, type: command.type, payload: command.payload,
 }, opaqueSandbox ? '*' : origin);
 // Tree selection can leave keyboard focus in the editor. Reapply its current inspect
 // mode to end the preview's transient hover without moving focus or changing selection.
 const releaseAlt = (event: KeyboardEvent) => {
  if (event.key === 'Alt' && inspecting && hovering) {
   hovering = false;
   post({ type: 'mode', payload: { mode: 'inspect' } });
  }
 };
 const listen = (event: MessageEvent<unknown>): void => {
  if (event.origin !== origin || event.source !== iframe.contentWindow) return;
  // Discard messages from a retired render before validating potentially large trees.
  const value = event.data;
  if (typeof value !== 'object' || value === null || !('renderId' in value) || value.renderId !== record.renderId || !('channelId' in value) || value.channelId !== record.channelId) return;
  const parsed = previewEventSchema.safeParse(value);
  if (!parsed.success) return;
  if (parsed.data.type === 'spacing-hover') hovering = parsed.data.payload.hoveredId !== null;
  onEvent(parsed.data);
 };
 window.addEventListener('message', listen);
 window.addEventListener('keyup', releaseAlt, true);
 return {
  send(command) {
   if (command.type === 'mode') {
    inspecting = command.payload !== null && 'mode' in command.payload && command.payload.mode === 'inspect';
    hovering = false;
   }
   post(command);
  },
  dispose() { window.removeEventListener('message', listen); window.removeEventListener('keyup', releaseAlt, true); },
 };
}
