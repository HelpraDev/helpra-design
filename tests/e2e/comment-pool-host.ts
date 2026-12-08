import type { Page } from '@playwright/test';
import type { AgentCommentDispatchPayload } from '../../src/embed/types.js';
import { dispatchPayloadSchema } from '../../src/service/agent/payload.js';

export async function installHost(page: Page, theme: 'light' | 'dark', locale: 'ru' | 'en',
  receive: (payload: AgentCommentDispatchPayload) => Promise<{ delivered: boolean }>, host: 'desktop' | 'orca' = 'desktop',
  agent = { id: 'fixture-chat', name: 'Fixture chat' }) {
  await page.exposeFunction('fixtureReceiveComment', (raw: unknown) => receive(dispatchPayloadSchema.parse(raw)));
  await page.addInitScript(({ theme, locale, host, agent }) => {
    if (window !== window.top) return;
    localStorage.setItem('helpra-design-ui-theme', theme);
    localStorage.setItem('helpra.ui.language', locale);
    window.helpraDesignHost = {
      getContext: async () => ({
        host, authMode: 'trusted-local', theme, locale, activeAgent: { ...agent, kind: 'session' },
        availableAgents: [], capabilities: { sendToAgent: true, nativeContextMenu: true, revealInFolder: false, fullscreenToggle: false },
      }),
      onContextChanged: () => () => {},
      contextMenu() {},
      sendToAgent: payload => Reflect.get(window, 'fixtureReceiveComment')(payload),
    };
  }, { theme, locale, host, agent });
}
