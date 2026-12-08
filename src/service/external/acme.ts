import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestListener } from 'node:http';
import path from 'node:path';
import * as acme from 'acme-client';
import { externalError } from '../../contracts/external.js';
import { certificateIsCurrent, certificateMaterialSchema, inspectCertificate, type ExternalCertificate } from './certificate.js';
import { ensurePrivateDirectory, readPrivateFile, writePrivateFile } from './private-storage.js';

const day = 24 * 60 * 60_000;
const checkInterval = 60 * 60_000;
const challengePath = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{1,256})$/;
const requestScope = new AsyncLocalStorage<AbortSignal>();

acme.axios.interceptors.request.use(options => {
  options.signal = requestScope.getStore();
  options.timeout = 15_000;
  options.maxRedirects = 0;
  return options;
});

// The certificate lifecycle owns retries, so Retry-After from a CA cannot delay server shutdown.
const retrySettings: unknown = Reflect.get(acme.axios.defaults, 'acmeSettings');
if (typeof retrySettings === 'object' && retrySettings !== null && 'retryMaxAttempts' in retrySettings) {
  retrySettings.retryMaxAttempts = 0;
}

export interface AcmeLifecycleOptions {
  directoryUrl?: string;
  now?: () => number;
  checkIntervalMs?: number;
}

export function createAcmeLifecycle(options: AcmeLifecycleOptions & {
  stateDir: string;
  hosts: readonly [string, string];
  email: string;
  signal: AbortSignal;
}) {
  const { hosts, signal } = options;
  const now = options.now ?? Date.now;
  const interval = options.checkIntervalMs ?? checkInterval;
  const challenges = new Map<string, string>();
  const tlsDir = path.join(options.stateDir, 'tls');
  const certificateFile = path.join(tlsDir, 'certificate.json');
  const accountFile = path.join(tlsDir, 'account.pem');
  let certificate: ExternalCertificate | undefined;
  let timer: NodeJS.Timeout | undefined;
  let renewing: Promise<void> | undefined;
  let closed = false;
  let nextAttempt = 0;
  let retryDelay = interval;

  const handleChallenge: RequestListener = (request, response) => {
    const hostsReceived = request.headersDistinct.host;
    const host = hostsReceived?.length === 1 ? hostsReceived[0] : undefined;
    const token = challengePath.exec(request.url ?? '')?.[1];
    const value = request.method === 'GET' && host && token && hosts.some(name => name === host)
      ? challenges.get(`${host}/${token}`) : undefined;
    response.writeHead(value ? 200 : 404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    response.end(value);
  };

  async function issue(): Promise<void> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    await requestScope.run(requestSignal, async () => {
      requestSignal.throwIfAborted();
      let accountKey = await readPrivateFile(accountFile, 16_384);
      if (!accountKey) {
        accountKey = (await acme.crypto.createPrivateEcdsaKey()).toString('utf8');
        await writePrivateFile(accountFile, accountKey);
      }
      const ca = new acme.Client({
        directoryUrl: options.directoryUrl ?? acme.directory.letsencrypt.production,
        accountKey, backoffAttempts: 6, backoffMin: 1000, backoffMax: 8000,
      });
      const key = await acme.crypto.createPrivateEcdsaKey();
      const [, csr] = await acme.crypto.createCsr({ altNames: [...hosts] }, key);
      const cert = await ca.auto({
        csr, email: options.email, termsOfServiceAgreed: true,
        challengePriority: ['http-01'], skipChallengeVerification: true, // The CA performs public DNS and port 80 validation.
        async challengeCreateFn({ identifier }, challenge, value) {
          requestSignal.throwIfAborted();
          if (challenge.type !== 'http-01' || !hosts.some(host => host === identifier.value) ||
              !/^[A-Za-z0-9_-]{1,256}$/.test(challenge.token)) throw externalError('external_acme_failed');
          challenges.set(`${identifier.value}/${challenge.token}`, value);
        },
        async challengeRemoveFn({ identifier }, { token }) {
          challenges.delete(`${identifier.value}/${token}`);
        },
      });
      requestSignal.throwIfAborted();
      const material = { cert, key: key.toString('utf8') };
      const candidate = inspectCertificate(material, hosts);
      if (!certificateIsCurrent(candidate, now()) || certificate && candidate.expiresAt <= certificate.expiresAt) {
        throw externalError('external_tls_invalid');
      }
      await writePrivateFile(certificateFile, JSON.stringify(material));
      certificate = candidate;
    }).finally(() => challenges.clear());
  }

  async function initialize(): Promise<void> {
    await ensurePrivateDirectory(tlsDir);
    const saved = await readPrivateFile(certificateFile, 128 * 1024);
    if (saved !== undefined) {
      try { certificate = inspectCertificate(certificateMaterialSchema.parse(JSON.parse(saved)), hosts); }
      catch { throw externalError('external_tls_invalid'); }
    }
    if (certificate && certificateIsCurrent(certificate, now())) return;
    try { await issue(); }
    catch { throw externalError(signal.aborted ? 'external_setup_interrupted' : 'external_acme_failed'); }
  }

  function schedule(delay = interval): void {
    if (closed || signal.aborted) return;
    timer = setTimeout(() => {
      const installed = certificate;
      if (!installed || now() >= Math.max(nextAttempt, installed.expiresAt - Math.min(30 * day, (installed.expiresAt - installed.validFrom) / 3))) {
        renewing = issue().then(() => {
          retryDelay = interval;
          nextAttempt = 0;
        }, () => {
          nextAttempt = now() + retryDelay;
          retryDelay = Math.min(retryDelay * 2, 6 * checkInterval);
          if (!signal.aborted) process.stderr.write('Helpra Design ACME renewal failed. Check DNS and HTTP port 80. A retry is scheduled.\n');
        }).finally(() => {
          renewing = undefined;
          schedule();
        });
      } else schedule();
    }, delay);
    timer.unref();
  }

  return {
    handleChallenge, initialize, schedule: () => schedule(0),
    current: () => certificate,
    async close() {
      closed = true;
      clearTimeout(timer);
      await renewing;
    },
  };
}
