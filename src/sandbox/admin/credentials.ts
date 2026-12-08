import { browserUuid } from '../../shared/browser-uuid.js';
import { z } from "zod";
import { connectedDeviceSchema, patLabelSchema, patLifetimeSchema } from "../../contracts/external-credentials.js";
import type { issuedDemoTokenSchema } from "./demo-token.js";
import { daysFromNow, demoInput, matchVersion, rejectDemoAction, type DemoRequest } from "./request.js";

type IssuedToken = z.infer<typeof issuedDemoTokenSchema>;
type DemoToken = IssuedToken["token"];
type Device = z.infer<typeof connectedDeviceSchema>;
const createToken = z.strictObject({ label: patLabelSchema, days: patLifetimeSchema });

function sampleCredential(label: string, days: number) {
  return { id: browserUuid(), label, createdAt: new Date().toISOString(), expiresAt: daysFromNow(days), lastUsedAt: null, version: 1 };
}

function issueToken(label: string, days: number): IssuedToken {
  const row = sampleCredential(label, days);
  return { token: { ...row, displayPrefix: "hd_demo_" + row.id.slice(0, 8) }, secret: "hd_demo_" + row.id };
}

export class DemoCredentials {
  readonly sample = issueToken("Demo review", 90);
  private readonly tokens = new Map<string, DemoToken>([[this.sample.token.id, this.sample.token]]);
  private readonly devices = new Map<string, Device>();
  private readonly issuedKeys = new Set<string>();

  constructor() {
    const device = { ...sampleCredential("Orca Demo", 90), clientId: "helpra-design-cli", flow: "browser" } as const;
    this.devices.set(device.id, device);
  }

  request(resource: "tokens" | "devices", id: string | undefined, request: DemoRequest) {
    const collection = resource === "tokens" ? this.tokens : this.devices;
    if (!id && request.method === "GET") return [...collection.values()].reverse();
    if (!id && request.method === "POST" && resource === "tokens") {
      const key = request.headers?.["Idempotency-Key"];
      if (!key || this.issuedKeys.has(key)) return rejectDemoAction("credential_conflict");
      const { label, days } = demoInput(createToken, request.body);
      const next = issueToken(label, days);
      this.tokens.set(next.token.id, next.token);
      this.issuedKeys.add(key);
      return next;
    }
    if (id && request.method === "DELETE") {
      const existing = collection.get(id) ?? rejectDemoAction("missing_reference");
      matchVersion(request, existing);
      collection.delete(id);
      return { revoked: true };
    }
    return rejectDemoAction();
  }
}
