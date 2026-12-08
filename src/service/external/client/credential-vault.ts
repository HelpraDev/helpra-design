import { DesignError } from '../../../contracts/design-error.js';

const service = 'Helpra Design CLI';
export interface CredentialVault {
  getPassword(): Promise<string | null>;
  setPassword(value: string): Promise<void>;
  deletePassword(): Promise<boolean>;
}

export function credentialVaultUnavailable(): DesignError {
  return new DesignError('service_unavailable', 'The system credential vault is unavailable. Unlock it and retry this command.');
}

export async function openCredentialVault(account: string, required: boolean): Promise<CredentialVault | undefined> {
  const platform = process.platform;
  if (!required && (process.env.HELPRA_DESIGN_CREDENTIAL_STORAGE === 'file' ||
      platform === 'linux' && !process.env.DBUS_SESSION_BUS_ADDRESS)) return;
  if (platform === 'darwin' || platform === 'win32' || platform === 'linux') {
    try {
      const { AsyncEntry } = await import('@napi-rs/keyring');
      // The Linux kernel keyring does not survive reboot. Use Secret Service or the private file.
      return new AsyncEntry(service, account, platform === 'linux' ? { linux: { store: 'secret-service' } } : undefined);
    } catch {
      if (required) throw credentialVaultUnavailable();
    }
  } else if (required) throw credentialVaultUnavailable();
}
