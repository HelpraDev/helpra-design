import { ideProviderIdSchema, type IdeProviderId, type SessionIde } from '../contracts/agent-providers.js';
import { z } from 'zod';
import { uiSessionIdSchema } from '../contracts/ui-session.js';
import { browserUiSession } from './browserUiSession.js';
import type { DesignClient } from './api.js';

const savedIde = z.object({ tab: uiSessionIdSchema, ide: ideProviderIdSchema });

class SessionIdePreference {
  private readonly listeners = new Set<() => void>();
  private value: SessionIde = 'auto';

  private changed = false;

  constructor(private readonly key: string) {
    if (typeof window === 'undefined') return;
    void browserUiSession().then(tab => {
      const saved = savedIde.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null')).data;
      if (this.changed || saved?.tab !== tab) return;
      this.value = saved.ide;
      for (const listener of this.listeners) listener();
    }).catch(() => { /* This tab can keep the preference in memory. */ });
  }

  snapshot = (): SessionIde => this.value;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  select(value: SessionIde): void {
    this.changed = true;
    const notify = this.value !== value;
    this.value = value;
    if (typeof window !== 'undefined') {
      void browserUiSession().then(tab => {
        if (this.value !== value) return;
        if (value === 'auto') sessionStorage.removeItem(this.key);
        else sessionStorage.setItem(this.key, JSON.stringify({ tab, ide: value }));
      }).catch(() => { /* This tab still owns the in-memory preference. */ });
    }
    if (notify) for (const listener of this.listeners) listener();
  }
}

const preferences = new Map<string, SessionIdePreference>();
export function sessionIdePreference(client: Pick<DesignClient, 'origin' | 'personalOwnerId'>): SessionIdePreference {
  const key = 'helpra-design:default-ide:' + JSON.stringify([client.origin, client.personalOwnerId ?? null]);
  let preference = preferences.get(key);
  if (!preference) {
    preference = new SessionIdePreference(key);
    preferences.set(key, preference);
  }
  return preference;
}

export function explicitIde(value: SessionIde): IdeProviderId | undefined {
  return value === 'auto' ? undefined : value;
}
