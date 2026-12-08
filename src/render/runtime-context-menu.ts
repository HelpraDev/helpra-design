import type { PreviewContextMenu, PreviewPan } from '../contracts/render.js';

/** Owns the native preview context menu and its selection while a right drag is pending. */
export function installPreviewContextMenu(
 send: (type: 'contextmenu', payload: PreviewContextMenu) => void,
 suppress: (event: Event) => void,
 activePan: () => { button: PreviewPan['button']; moved: boolean } | undefined,
 createId: () => string,
) {
 let lastRightDragMoved = false;
 type MenuSnapshot = {
  menuId: string;
  target: HTMLElement;
  isTextControl: boolean;
  selectionStart: number;
  selectionEnd: number;
  range?: { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number };
  selectedText: string;
  truncated: boolean;
 };
 let pending: { payload: PreviewContextMenu; snapshot: MenuSnapshot | null } | null = null;
 let contextMenuSnapshot: MenuSnapshot | null = null;
 const MAX_MENU_SELECTION_CHARS = 65536;
 document.addEventListener('focusin', (event) => {
  if (contextMenuSnapshot && event.target !== contextMenuSnapshot.target) contextMenuSnapshot = null;
 }, true);
 document.addEventListener('contextmenu', (event) => {
  suppress(event);
  const target = event.target instanceof HTMLElement ? event.target : null;
  const isTextControl = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
  const editableTarget = Boolean(target && (isTextControl || target.isContentEditable));
  const menuId = createId();
  const selectionStart = isTextControl ? (target.selectionStart ?? target.value.length) : 0;
  const selectionEnd = isTextControl ? (target.selectionEnd ?? target.value.length) : 0;
  const domSelection = !isTextControl ? window.getSelection?.() : null;
  const domRange = domSelection && domSelection.rangeCount > 0 ? domSelection.getRangeAt(0) : null;
  const range = domRange
   ? { startContainer: domRange.startContainer, startOffset: domRange.startOffset, endContainer: domRange.endContainer, endOffset: domRange.endOffset }
   : undefined;
  const rawSelectedText = isTextControl
   ? target.value.slice(selectionStart, selectionEnd)
   : String(domSelection ?? '');
  const selectionTruncated = rawSelectedText.length > MAX_MENU_SELECTION_CHARS;
  const selectedText = selectionTruncated ? rawSelectedText.slice(0, MAX_MENU_SELECTION_CHARS) : rawSelectedText;
  const snapshot = editableTarget && target
   ? { menuId, target, isTextControl, selectionStart, selectionEnd, ...(range ? { range } : {}), selectedText, truncated: selectionTruncated }
   : null;
  // Chromium reports pointerType "mouse" even for keyboard context menus.
  const keyboard = event.button === -1 || (event.button === 0 && !event.ctrlKey && !('pointerType' in event && event.pointerType));
  const payload: PreviewContextMenu = {
   clientX: event.clientX,
   clientY: event.clientY,
   input: keyboard ? 'keyboard' : 'pointer',
   editableTarget,
   selectedText,
   menuId,
   ...(editableTarget ? {
    editableReadOnly: isTextControl ? (target.readOnly || target.disabled) : !target?.isContentEditable,
    editableHasSelection: rawSelectedText.length > 0,
    ...(selectionTruncated ? { selectionTruncated: true } : {}),
   } : {}),
  };
  const pan = activePan();
  if (!keyboard && pan) {
   if (!pan.moved && pan.button === 2) {
    pending = { payload, snapshot };
   }
   return;
  }
  if (!keyboard && lastRightDragMoved) { lastRightDragMoved = false; return; }
  contextMenuSnapshot = snapshot;
  send('contextmenu', payload);
 }, true);

 function edit(data: Record<string, unknown>, exactKeys: (value: Record<string, unknown>, keys: string[]) => boolean,
  validId: (value: unknown) => value is string) {
  const { action, text, menuId } = data;
  if (!exactKeys(data, ['action', ...(text !== undefined ? ['text'] : []), ...(menuId !== undefined ? ['menuId'] : [])])) return;
  if (action !== 'cut' && action !== 'copy' && action !== 'paste' && action !== 'selectAll') return;
  if (text !== undefined && (typeof text !== 'string' || text.length > MAX_MENU_SELECTION_CHARS)) return;
  if (menuId !== undefined && !validId(menuId)) return;
  const snap = contextMenuSnapshot;
  if (menuId !== undefined && (!snap || snap.menuId !== menuId || !snap.target.isConnected)) {
   return;
  }
  const target = snap && snap.target.isConnected ? snap.target : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  if (target) {
   target.focus();
   const isTextControl = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
   if (action === 'selectAll') {
    if (isTextControl) target.select();
    else document.execCommand('selectAll');
   } else if (action === 'copy') {
    document.execCommand('copy');
   } else if (action === 'cut') {
    if (snap?.truncated) return;
    if (isTextControl && !target.readOnly && !target.disabled) {
     const start = target.selectionStart ?? 0, end = target.selectionEnd ?? 0;
     const currentSelected = target.value.slice(start, end);
     const matchesSnapshot = !snap || (start === snap.selectionStart && end === snap.selectionEnd && currentSelected === snap.selectedText);
     if (end > start && matchesSnapshot) {
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(target, target.value.slice(0, start) + target.value.slice(end));
      target.setSelectionRange(start, start);
      target.dispatchEvent(new Event('input', { bubbles: true }));
      contextMenuSnapshot = null;
     }
    } else if (target.isContentEditable) {
     const sel = window.getSelection?.();
     const cur = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
     const matchesRange = !snap || (
      Boolean(snap.range && cur) &&
      cur?.startContainer === snap.range?.startContainer &&
      cur?.startOffset === snap.range?.startOffset &&
      cur?.endContainer === snap.range?.endContainer &&
      cur?.endOffset === snap.range?.endOffset &&
      String(sel ?? '') === snap.selectedText
     );
     if (matchesRange) {
      document.execCommand('delete');
      contextMenuSnapshot = null;
     }
    }
   } else if (action === 'paste') {
    if (typeof text === 'string') {
     if (text.length === 0) {
      contextMenuSnapshot = null;
      return;
     }
     if (isTextControl && !target.readOnly && !target.disabled) {
      const len = target.value.length;
      const start = Math.min(snap ? snap.selectionStart : (target.selectionStart ?? len), len);
      const end = Math.min(Math.max(start, snap ? snap.selectionEnd : (target.selectionEnd ?? len)), len);
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(target, target.value.slice(0, start) + text + target.value.slice(end));
      const caret = start + text.length;
      target.setSelectionRange(caret, caret);
      target.dispatchEvent(new Event('input', { bubbles: true }));
      contextMenuSnapshot = null;
     } else {
      document.execCommand('insertText', false, text);
      contextMenuSnapshot = null;
     }
    } else {
     document.execCommand('paste');
     contextMenuSnapshot = null;
    }
   }
  }
 }

 return {
  edit,
  startRightDrag() { lastRightDragMoved = false; pending = null; },
  discardPending() { pending = null; },
  finishPan(phase: 'end' | 'cancel', button: PreviewPan['button'], moved: boolean) {
   lastRightDragMoved = button === 2 && moved;
   const deferred = phase === 'end' && button === 2 && !moved ? pending : null;
   pending = null;
   return () => {
    if (!deferred) return;
    contextMenuSnapshot = deferred.snapshot;
    send('contextmenu', deferred.payload);
   };
  },
 };
}
