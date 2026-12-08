import type { z } from "zod";
import type { connectedDeviceSchema } from "../../contracts/external-credentials.js";
import { useWorkbenchLanguage } from "../workbenchI18n.js";
import { RevokeCredentialButton } from "./RevokeCredentialButton.js";
import { credentialText } from "./credential-copy.js";
import { credentialConnected, credentialDate, credentialUse } from "./credential-dates.js";
import { DeviceIcon } from "./DeviceIcon.js";

export type ConnectedDevice = z.infer<typeof connectedDeviceSchema>;
export function ConnectedDevices({ devices, pending, onRevoke }: {
  devices: ConnectedDevice[]; pending?: boolean; onRevoke(device: ConnectedDevice): void;
}) {
  const { language } = useWorkbenchLanguage();
  const text = (key: Parameters<typeof credentialText>[1]) => credentialText(language, key);
  return <section aria-label={text("connectedDevices")} className="personal-devices">
    <h2>{text("connectedDevices")}</h2>
    {devices.length === 0 ? <p className="account-muted">{text("noDevices")}</p>
      : <ul className="personal-device-list">
        {devices.map(device => <li key={device.id} className="personal-device-row">
          <DeviceIcon kind={device.flow === "browser" ? "laptop" : "terminal"} />
          <div>
            <strong>{device.label} · helpra-design CLI</strong>
            <small data-tooltip={`${text("expiry")} · ${credentialDate(device.expiresAt, language)}`}>
              {text("deviceConnected")} {credentialConnected(device.createdAt, language)}
              {" · "}{device.lastUsedAt ? `${text("deviceUsed")} ${credentialUse(device.lastUsedAt, language).toLocaleLowerCase(language)}` : text("unused")}
              <span className="personal-expiry-sr"> · {text("expiry")} {credentialDate(device.expiresAt, language)}</span>
            </small>
          </div>
          <RevokeCredentialButton label={`${text("revoke")} «${device.label}»`} disabled={pending} onClick={() => onRevoke(device)} />
        </li>)}
      </ul>}
  </section>;
}
