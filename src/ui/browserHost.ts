import { z } from 'zod';
import { connectDesignHost, type HelpraDesignHostBridge, type HelpraDesignHostContext } from '../embed/index.js';
import { setUiTheme } from './uiTheme.js';
import { setLanguage } from './workbenchI18n.js';

const target = z.object({ id: z.string().min(1).max(200), name: z.string().min(1).max(120), kind: z.enum(['bot', 'session', 'worker', 'webhook']), isActiveDefault: z.boolean().optional() });
const contextSchema = z.object({
  host: z.enum(['orca', 'desktop']), authMode: z.literal('trusted-local'),
  theme: z.string(), locale: z.enum(['ru', 'en']),
  activeAgent: target.nullable(), availableAgents: z.array(target).max(64),
  initialView: z.enum(['projects_and_ds', 'project', 'design_systems']).optional(),
  initialTarget: z.object({
    workingCopyId: z.string().optional(), systemId: z.string().optional(), canvasId: z.string().optional(),
    pageId: z.string().optional(), artboardId: z.string().optional(),
  }).optional(),
  capabilities: z.object({
    sendToAgent: z.boolean(), nativeContextMenu: z.boolean(), revealInFolder: z.boolean(), fullscreenToggle: z.boolean(),
  }),
});

export interface BrowserHost {
  bridge: HelpraDesignHostBridge;
  snapshot(): HelpraDesignHostContext;
  subscribe(listener: () => void): () => void;
}

function applyPreferences(context: HelpraDesignHostContext) {
  setLanguage(context.locale);
  if (context.theme === 'light' || context.theme === 'dark') setUiTheme(context.theme);
}

let initialized: Promise<BrowserHost | undefined> | undefined;
export function connectBrowserHost(parentOrigin?: string): Promise<BrowserHost | undefined> {
  return initialized ??= initialize(parentOrigin).catch(() => undefined);
}

async function initialize(parentOrigin?: string): Promise<BrowserHost | undefined> {
  const bridge = connectDesignHost(parentOrigin ? { parentOrigin } : undefined);
  if (!bridge) return undefined;
  const verified = contextSchema.safeParse(await bridge.getContext());
  if (!verified.success) return undefined;
  let context: HelpraDesignHostContext = verified.data;
  const listeners = new Set<() => void>();
  applyPreferences(context);
  const url = new URL(location.href);
  if (!url.search) {
    for (const [key, value] of Object.entries(context.initialTarget ?? {})) if (value) url.searchParams.set(key, value);
    if (context.initialView === 'design_systems') url.searchParams.set('view', 'design-systems');
    if (url.search) history.replaceState(history.state, '', url);
  }
  const unsubscribe = bridge.onContextChanged(patch => {
    const result = contextSchema.safeParse({ ...context, ...patch });
    if (!result.success) return;
    const previous = context;
    context = result.data;
    if (context.theme !== previous.theme || context.locale !== previous.locale) applyPreferences(context);
    for (const listener of listeners) listener();
  });
  let fullscreen = false;
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'F11' || !context.capabilities.fullscreenToggle || !bridge?.setFullscreen) return;
    event.preventDefault();
    fullscreen = !fullscreen;
    void bridge.setFullscreen(fullscreen).catch(() => { fullscreen = !fullscreen; });
  }
  function onClick(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element) || !bridge?.openExternal) return;
    const link = event.target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement)) return;
    const url = new URL(link.href);
    if (url.origin === location.origin || !['https:', 'http:'].includes(url.protocol)) return;
    event.preventDefault();
    void bridge.openExternal(url.href).catch(() => undefined);
  }
  window.addEventListener('keydown', onKey);
  window.addEventListener('click', onClick);
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    unsubscribe();
    window.removeEventListener('keydown', onKey);
    window.removeEventListener('click', onClick);
  });
  return {
    bridge, snapshot: () => context,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}
