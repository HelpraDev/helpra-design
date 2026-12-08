/** Serialized into the owned preview SDK for verified archived workspace recipes. */
export function installArchiveWorkspaceNavigation(createId: () => string): void {
 type Layout = {
  shell: HTMLElement;
  navigation: HTMLElement;
  header: HTMLElement;
  button: HTMLButtonElement;
  separator?: HTMLElement;
  leftWindowControls?: HTMLElement;
  kind: 'business' | 'works';
 };

 // Each match is an app-level navigation control beside its content, with
 // the activity-specific lists and drawers nested inside that content.
 function layouts(): Layout[] {
  const result: Layout[] = [];
  for (const shell of document.querySelectorAll<HTMLElement>('.helpra-shell:not(.helpra-shell--sidebar-hidden, .kbt-shell--rail)')) {
   const navigation = shell.querySelector<HTMLElement>(':scope > aside.helpra-sidebar:not(.kbt-rail)');
   const button = navigation?.querySelector<HTMLButtonElement>(':scope > .helpra-sidebar__brand > button.helpra-sidebar__collapse[type="button"][aria-label="Скрыть боковую панель"]');
   const stage = shell.querySelector<HTMLElement>(':scope > main.helpra-stage');
   const header = stage?.querySelector<HTMLElement>(':scope > .helpra-stage__topbar, :scope > .helpra-stage__body > .workspace-view > .kbt-bar, :scope > .helpra-stage__body > .workspace-view > .kbt-window > .kbt-bar');
   const separator = shell.querySelector<HTMLElement>(':scope > .helpra-panel-resizer') ?? undefined;
   if (navigation && button && header && navigation.nextElementSibling === (separator ?? stage) &&
       (!separator || separator.nextElementSibling === stage)) {
    result.push({ shell, navigation, header, button, separator, kind: 'business' });
   }
  }

  for (const navigation of document.querySelectorAll<HTMLElement>('body > div > nav#sidebar')) {
   const shell = navigation.parentElement;
   if (shell?.querySelector(':scope > input#hc-sb')) continue;
   const header = navigation.nextElementSibling?.matches('main')
    ? navigation.nextElementSibling.querySelector<HTMLElement>(':scope > header.hc-top') : null;
   const button = navigation.querySelector<HTMLButtonElement>(
    ':scope > div > button[type="button"][aria-controls="sidebar"][aria-expanded="true"]:is([aria-label="Collapse sidebar"], [aria-label="Свернуть боковую панель"])');
   const leftWindowControls = shell?.querySelector<HTMLElement>(':scope > .hc-tl') ?? undefined;
   if (shell && button && header && (leftWindowControls || shell.querySelector(':scope > .hc-wc'))) {
    result.push({ shell, navigation, header, button, leftWindowControls, kind: 'works' });
   }
  }
  return result;
 }

 function temporaryStyle(element: HTMLElement, properties: Record<string, string>): () => void {
  const saved = Object.keys(properties).map(name => [name, element.style.getPropertyValue(name), element.style.getPropertyPriority(name)] as const);
  const hadStyle = element.hasAttribute('style');
  for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value, 'important');
  return () => {
   for (const [name, value, priority] of saved) {
    if (value) element.style.setProperty(name, value, priority);
    else element.style.removeProperty(name);
   }
   if (!hadStyle && !element.style.length) element.removeAttribute('style');
  };
 }

 function bind({ shell, navigation, header, button, separator, leftWindowControls, kind }: Layout): void {
  const home = button.parentElement;
  const next = button.nextSibling;
  const label = button.getAttribute('aria-label');
  const title = button.getAttribute('title');
  if (!home || !label || button.disabled || button.closest('[inert], [hidden]') ||
      button.matches('[aria-disabled="true"], [popovertarget], [commandfor]')) return;
  navigation.id ||= `helpra-preview-navigation-${createId()}`;
  button.setAttribute('aria-controls', navigation.id);
  button.setAttribute('aria-expanded', 'true');
  const restoreLabel = label === 'Collapse sidebar' ? 'Show sidebar' : 'Показать боковую панель';
  let restore: (() => void) | undefined;

  button.addEventListener('click', event => {
   // Inspect and comment consume clicks in the SDK capture handler.
   if (event.defaultPrevented) return;
   if (restore) {
    restore();
    restore = undefined;
   } else {
    if (!navigation.getBoundingClientRect().width || !header.getBoundingClientRect().width) return;
    const size = button.getBoundingClientRect().width;
    const offset = leftWindowControls
     ? Math.ceil(leftWindowControls.getBoundingClientRect().right - shell.getBoundingClientRect().left) + 8 : 12;
    const padding = Math.max(parseFloat(getComputedStyle(header).paddingInlineStart) || 0, offset + size + 12);
    const changes = [
     temporaryStyle(navigation, { transition: 'none', display: 'none' }),
     temporaryStyle(header, {
      'padding-inline-start': `${padding}px`,
      ...(getComputedStyle(header).position === 'static' ? { position: 'relative' } : {}),
     }),
     temporaryStyle(button, { position: 'absolute', inset: `50% auto auto ${offset}px`, translate: '0 -50%', 'z-index': '1' }),
    ];
    if (separator) changes.push(temporaryStyle(separator, { display: 'none' }));
    if (kind === 'business') {
     changes.push(temporaryStyle(shell, { 'grid-template-columns': 'minmax(0, 1fr)' }));
     button.classList.replace('helpra-sidebar__collapse', 'helpra-sidebar__restore');
    }
    header.prepend(button);
    button.setAttribute('aria-label', restoreLabel);
    button.setAttribute('title', restoreLabel);
    button.setAttribute('aria-expanded', 'false');
    restore = () => {
     for (const change of changes) change();
     if (kind === 'business') button.classList.replace('helpra-sidebar__restore', 'helpra-sidebar__collapse');
     home.insertBefore(button, next);
     button.setAttribute('aria-label', label);
     if (title === null) button.removeAttribute('title');
     else button.setAttribute('title', title);
     button.setAttribute('aria-expanded', 'true');
    };
   }
   button.focus({ preventScroll: true });
  });
 }

 const mount = () => layouts().forEach(bind);
 if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
 else mount();
}
