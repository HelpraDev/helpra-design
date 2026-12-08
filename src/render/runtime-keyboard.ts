type PreviewNavigationKey = Event & Pick<KeyboardEvent,
 'key' | 'keyCode' | 'isComposing' | 'repeat' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>;

export function handlePreviewNavigationKey(
 event: PreviewNavigationKey,
 mode: string,
 fullscreenNavigation: boolean,
 send: (type: 'cancel-comment' | 'navigate-back' | 'navigate-forward', payload: Record<string, never>) => void,
 suppress: (event: Event) => void,
): boolean {
 if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
  if (event.repeat || event.defaultPrevented) return true;
  if (mode === 'view') {
   // Snapshot open overlays before handlers and native dismissal can close them.
   const roots = [document, ...event.composedPath().filter(target => target instanceof ShadowRoot)];
   if (roots.some(root => root.querySelector('dialog[open], :modal, :popover-open:not([data-helpra-internal])') ||
    Array.from(root.querySelectorAll(':is([role="dialog"], [role="alertdialog"]):not(dialog)')).some(
     dialog => dialog.checkVisibility({ visibilityProperty: true })
    ))) return true;
   // Preview key handlers, including window listeners, can still prevent this key.
   setTimeout(() => {
    if (!event.defaultPrevented) send('cancel-comment', {});
   }, 0);
   return true;
  }
  // The editor owns the current tool even while its mode message is in flight.
  if (mode === 'comment') suppress(event);
  send('cancel-comment', {});
  return true;
 }

 const back = event.key === 'ArrowLeft';
 if (!back && (!fullscreenNavigation || event.key !== 'ArrowRight')) return false;
 if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return false;
 if (event.composedPath().some(target => target instanceof HTMLElement &&
   (target.isContentEditable || target.matches('input, textarea, select')))) return false;
 event.preventDefault();
 if (!event.repeat) send(back ? 'navigate-back' : 'navigate-forward', {});
 return true;
}
