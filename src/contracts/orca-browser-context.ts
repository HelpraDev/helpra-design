import { z } from 'zod';

export const orcaBrowserContextHeader = 'x-helpra-orca-context';
export const orcaCurrentDeliveryHeader = 'x-helpra-orca-current';
export const orcaPageProofHeader = 'x-helpra-orca-page-proof';
export const orcaPageEnrollmentHeader = 'x-helpra-orca-page-enrollment';
export const orcaPageProofRejected = 'rejected';
export const orcaPageProofVerified = 'verified';
export const orcaLegacyEnrollment = 'legacy';
export const orcaModernEnrollment = 'modern';
export const orcaTabMarkerParam = '_helpraOrcaTab';
const documentId = z.uuid({ version: 'v4' });
export const orcaBrowserContextSchema = z.union([z.literal('external'), documentId]);
export const orcaPageEnrollmentSchema = z.string().transform(value => value.includes('.') ? value.split('.') : value)
  .pipe(z.union([z.literal('pending'), z.literal('recovering'), z.tuple([documentId, documentId]),
    z.tuple([documentId, documentId, z.literal('recovering')])]));
export type OrcaPageEnrollment = z.infer<typeof orcaPageEnrollmentSchema>;
export const orcaPageProofSchema = z.string().regex(/^[a-f0-9]{64}$/);
export type OrcaBrowserContext = z.infer<typeof orcaBrowserContextSchema>;

export function orcaTabTitleSuffix(marker: string): string {
  // Unicode tag characters let Orca report the enrollment marker without changing the visible title.
  return Array.from('helpra-orca:' + marker, char => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join('');
}

export function stripOrcaTabQueryMarker(search: string): string {
  if (!new URLSearchParams(search).has(orcaTabMarkerParam)) return search;
  const query = search.slice(1).split('&').filter(part => !new URLSearchParams('?' + part).has(orcaTabMarkerParam)).join('&');
  return query ? '?' + query : '';
}

export function stripOrcaTabMarker(url: URL): URL {
  const search = stripOrcaTabQueryMarker(url.search);
  if (search !== url.search) url.search = search;
  return url;
}
