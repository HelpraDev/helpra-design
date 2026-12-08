import { DesignError } from '../../../contracts/design-error.js';
import type { SmtpInput, SmtpView } from '../../../contracts/external-integrations.js';
import type { MailSender } from '../mail-outbox.js';
import type { ExternalStore } from '../store.js';
import { integrationConflict } from './protocol.js';
import type { IntegrationNetwork } from './network.js';
import { deliverSmtp } from './smtp.js';

const passwordRequired = () => new DesignError('smtp_password_required', 'Enter the password for this SMTP login.');

export async function smtpCredentials(store: ExternalStore, view: SmtpView, input: SmtpInput) {
  const { secret: replacement, ...settings } = input;
  if (!settings.login) {
    if (replacement !== undefined) throw new DesignError('invalid_input', 'An SMTP password requires a login.');
    return { ...settings, secret: null };
  }
  const saved = view.settings;
  if (replacement !== undefined) return { ...settings, secret: replacement };
  if (!view.hasSecret || saved?.host !== settings.host || saved.port !== settings.port ||
      saved.login !== settings.login || saved.tlsPolicy !== settings.tlsPolicy) throw passwordRequired();
  const secret = await store.integration({ action: 'smtpCredential', version: view.version });
  if (secret === null) throw integrationConflict();
  return { ...settings, secret };
}

export function smtpMailSource(store: ExternalStore, network: IntegrationNetwork, controlOrigin: string, override?: MailSender) {
  async function configuration() {
    const view = await store.integration({ action: 'readSmtp' });
    return view.enabled && view.settings ? { ...view, settings: view.settings } : null;
  }
  return {
    async version() { return override?.transportVersion ?? (await configuration())?.version ?? null; },
    async sender(): Promise<MailSender | undefined> {
      if (override) return override;
      const config = await configuration();
      if (!config) return;
      return {
        transportVersion: config.version,
        async send(message, signal, checkClaim) {
          const latest = await configuration();
          if (latest?.version !== config.version) return { result: 'failed', failure: 'transport_changed' };
          try {
            const settings = await smtpCredentials(store, config, config.settings);
            return deliverSmtp(network, settings, message, signal, controlOrigin, checkClaim);
          } catch (error) {
            if (error instanceof DesignError && (error.code === 'external_account_key_unavailable' || error.code === 'external_secret_invalid')) {
              return { result: 'failed', failure: error.code };
            }
            throw error;
          }
        },
      };
    },
  };
}
