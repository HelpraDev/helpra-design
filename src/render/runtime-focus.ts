/** Embedded previews receive their tool from the editor after the SDK starts. */
export function protectEditorFocus() {
 let mode: string | undefined;
 let initialFocus: (() => void) | undefined;
 const policy = 'featurePolicy' in document ? document.featurePolicy : undefined;
 const focusFeature = 'focus-without-user-activation';
 const requiresActivation = Boolean(policy && typeof policy === 'object' &&
  'features' in policy && typeof policy.features === 'function' && policy.features().includes(focusFeature) &&
  'allowsFeature' in policy && typeof policy.allowsFeature === 'function' && !policy.allowsFeature(focusFeature));
 const requestFocus = (focus: () => void) => {
  if (!mode) initialFocus = focus;
  // Keep authored autofocus from attempting to steal focus when the browser would block it.
  else if (mode !== 'comment' && (!requiresActivation || document.hasFocus() || navigator.userActivation?.isActive)) focus();
 };
 if (parent !== window) {
  // Preserve DOM, accessibility and hit testing. Only authored focus requests are deferred or ignored.
  for (const prototype of [HTMLElement.prototype, SVGElement.prototype]) {
   const focus = prototype.focus;
   prototype.focus = function (options?: FocusOptions) { requestFocus(() => focus.call(this, options)); };
  }
  // select() also focuses an input in Chromium, independently of HTMLElement.focus().
  for (const prototype of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
   const select = prototype.select;
   prototype.select = function () { requestFocus(() => select.call(this)); };
  }
  const focusWindow = window.focus;
  window.focus = () => requestFocus(() => focusWindow.call(window));

  // Native dialogs and popovers run focusing steps without calling the JS focus method.
  document.addEventListener('beforetoggle', event => {
   const target = event.target;
   if ((mode && mode !== 'comment') || !(target instanceof HTMLElement) || target.inert ||
       !('newState' in event) || event.newState !== 'open') return;
   target.inert = true;
   queueMicrotask(() => { target.inert = false; });
  }, true);
 }
 return (next: string) => {
  mode = next;
  const deferred = initialFocus;
  initialFocus = undefined;
  if (deferred) requestFocus(deferred);
 };
}
