import * as crypto from 'node:crypto';
import { createSecureContext, type SecureContext } from 'node:tls';
import { z } from 'zod';
import { externalError } from '../../contracts/external.js';

export const certificateMaterialSchema = z.strictObject({ cert: z.string().min(1), key: z.string().min(1) });
export type CertificateMaterial = z.infer<typeof certificateMaterialSchema>;

export interface ExternalCertificate {
  context: SecureContext;
  validFrom: number;
  expiresAt: number;
}

export function inspectCertificate(material: CertificateMaterial, hostnames: readonly string[]): ExternalCertificate {
  try {
    const chain = material.cert.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    const certs = chain.map(pem => new crypto.X509Certificate(pem));
    const leaf = certs[0];
    if (!leaf || !leaf.checkPrivateKey(crypto.createPrivateKey(material.key)) ||
        !hostnames.every(host => leaf.checkHost(host, { subject: 'never' }))) throw externalError('external_tls_invalid');
    const validFrom = Math.max(...certs.map(cert => cert.validFromDate.getTime()));
    const expiresAt = Math.min(...certs.map(cert => cert.validToDate.getTime()));
    if (!Number.isFinite(validFrom) || !Number.isFinite(expiresAt) || validFrom >= expiresAt) {
      throw externalError('external_tls_invalid');
    }
    const context = createSecureContext({ ...material, minVersion: 'TLSv1.2' });
    return { context, validFrom, expiresAt };
  } catch { throw externalError('external_tls_invalid'); }
}

export function certificateIsCurrent(certificate: ExternalCertificate, now: number): boolean {
  return certificate.validFrom <= now && now < certificate.expiresAt;
}
