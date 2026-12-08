import {
  orcaBrowserContextHeader, orcaCurrentDeliveryHeader, orcaPageEnrollmentHeader, orcaPageProofHeader,
  orcaLegacyEnrollment, orcaModernEnrollment, orcaPageProofRejected, orcaPageProofSchema, orcaPageProofVerified,
  orcaTabMarkerParam, orcaTabTitleSuffix, stripOrcaTabMarker, type OrcaBrowserContext,
} from '../contracts/orca-browser-context.js';

const enrollmentAttempts = 3;
export const orcaEnrollmentBackoffMs = 750;
let detection: Promise<boolean> | undefined;
let probe: ReturnType<typeof newProbe> | undefined;
let page: { marker: string; proof: string } | undefined;
let recovering = false;
let legacyEnrolled = false;
let titleSuffix: string | undefined;

async function canEnroll(host?: 'desktop' | 'orca'): Promise<boolean> {
  if (window.top !== window || !/\bElectron\/[\d.]+\b/i.test(navigator.userAgent)) return false;
  try {
    host ??= (await window.helpraDesignHost?.getContext())?.host;
  } catch { return false; }
  return host !== 'desktop';
}

function newProbe(copy: string | null = null) {
  // Keep the title challenge private even after publishing the URL marker.
  return { marker: crypto.randomUUID(), challenge: crypto.randomUUID(), copy, attempts: 0, nextAttempt: 0, active: false };
}

function challengeHeader(candidate: ReturnType<typeof newProbe>): string {
  return `${candidate.marker}.${candidate.challenge}${recovering ? '.recovering' : ''}`;
}

export function orcaBrowserContext(): OrcaBrowserContext {
  return page?.marker ?? 'external';
}

export function orcaBrowserNeedsProbe(): boolean {
  return Boolean(probe && probe.attempts < enrollmentAttempts && editorRoute(new URL(location.href)));
}

export async function orcaBrowserHeaders(followCurrent?: boolean, host?: 'desktop' | 'orca', discovery = false): Promise<Record<string, string>> {
  const copy = new URL(location.href).searchParams.get('workingCopyId');
  if (await (detection ??= canEnroll(host)) && !page) {
    if (!probe) probe = newProbe(copy);
    else if (copy && copy !== probe.copy && !recovering) {
      legacyEnrolled = false;
      probe = newProbe(copy);
    }
  }
  let enrollment: string | undefined = probe ? (recovering ? 'recovering' : 'pending') : undefined;
  if (discovery && probe && orcaBrowserNeedsProbe() && Date.now() >= probe.nextAttempt) {
    probe.attempts++;
    probe.active = true;
    probe.nextAttempt = Date.now() + orcaEnrollmentBackoffMs;
    enrollment = challengeHeader(probe);
  }
  syncOrcaTabUrl();
  return { [orcaBrowserContextHeader]: orcaBrowserContext(), ...(followCurrent && { [orcaCurrentDeliveryHeader]: '1' }),
    ...(enrollment && { [orcaPageEnrollmentHeader]: enrollment }), ...(page && { [orcaPageProofHeader]: page.proof }) };
}

export function rememberOrcaPageProof(response: Response | undefined, sent: Record<string, string>): void {
  const reply = response?.headers.get(orcaPageProofHeader);
  const mode = response?.ok && response.headers.get(orcaPageEnrollmentHeader);
  const sameProof = page && sent[orcaPageProofHeader] === page.proof;
  if (sameProof && reply === orcaPageProofVerified) {
    recovering = false;
  } else if (sameProof && reply === orcaPageProofRejected) {
    page = undefined;
    probe = { ...newProbe(), nextAttempt: Date.now() + orcaEnrollmentBackoffMs };
    if (recovering) probe.attempts = enrollmentAttempts;
    recovering = true;
  } else if (probe && legacyEnrolled && mode === orcaModernEnrollment && sent[orcaPageEnrollmentHeader] === 'pending') {
    legacyEnrolled = false;
    probe = newProbe(probe.copy);
  } else if (probe && sent[orcaPageEnrollmentHeader] === challengeHeader(probe)) {
    probe.active = false;
    const proof = response?.ok && orcaPageProofSchema.safeParse(reply).data;
    if (proof) {
      page = { marker: probe.marker, proof };
      probe = undefined;
    } else if (mode === orcaLegacyEnrollment && !recovering) {
      probe.attempts = enrollmentAttempts;
      legacyEnrolled = true;
    }
  } else return;
  syncOrcaTabUrl();
}

function editorRoute(url: URL): boolean {
  return url.pathname === '/' && url.searchParams.has('workingCopyId');
}

export function localOrcaTabUrl(url: URL): URL {
  const marker = editorRoute(url) ? page?.marker : undefined;
  const markers = url.searchParams.getAll(orcaTabMarkerParam);
  if (marker && markers.length === 1 && markers[0] === marker) return url;
  stripOrcaTabMarker(url);
  if (marker) url.search += (url.search ? '&' : '?') + orcaTabMarkerParam + '=' + marker;
  return url;
}

export function syncOrcaTabUrl(): void {
  const url = localOrcaTabUrl(new URL(location.href));
  if (url.href !== location.href) history.replaceState(history.state, '', url);
  const nextSuffix = probe && (probe.active || probe.attempts < enrollmentAttempts) && editorRoute(url)
    ? orcaTabTitleSuffix(probe.challenge) : undefined;
  if (titleSuffix && nextSuffix !== titleSuffix && document.title.endsWith(titleSuffix)) {
    document.title = document.title.slice(0, -titleSuffix.length);
  }
  titleSuffix = nextSuffix;
  if (titleSuffix && !document.title.endsWith(titleSuffix)) document.title += titleSuffix;
}
