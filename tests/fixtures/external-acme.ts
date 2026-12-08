import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { controlHost, previewHost, request, type makeTestAuthority } from './external-network.js';

const signedRequest = z.object({ payload: z.string(), protected: z.string(), signature: z.string() });
const jwkSchema = z.object({ crv: z.literal('P-256'), kty: z.literal('EC'), x: z.string(), y: z.string() });
const protectedHeader = z.object({ alg: z.literal('ES256'), nonce: z.string(), url: z.string(), jwk: jwkSchema.optional(), kid: z.string().optional() });
const orderInput = z.object({ identifiers: z.array(z.object({ type: z.literal('dns'), value: z.string() })) });

type Orders = Map<string, {
  challenges: Array<{ host: string; token: string; proven: boolean }>;
  certificate?: string;
}>;

function decode(value: string): unknown {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
}

export async function fakeAcmeAuthority(authority: Awaited<ReturnType<typeof makeTestAuthority>>, challengePort: number) {
  const orders: Orders = new Map();
  const nonces = new Set<string>();
  let account: z.infer<typeof jwkSchema> | undefined;
  let thumbprint: string;
  const checks: string[] = [];
  let failure: string | undefined;
  let orderAttempts = 0;
  let days = 2;
  let rejectOrders = false;
  let releaseOrder = () => {};
  const holdFirstOrder = new Promise<void>(resolve => { releaseOrder = resolve; });

  function send(response: ServerResponse, status: number, data?: unknown, location?: string) {
    const nonce = randomBytes(18).toString('base64url');
    nonces.add(nonce);
    response.writeHead(status, {
      'Replay-Nonce': nonce, 'Content-Type': typeof data === 'string' ? 'application/pem-certificate-chain' : 'application/json',
      ...(location ? { Location: baseUrl + location } : {}),
    });
    response.end(data === undefined || typeof data === 'string' ? data : JSON.stringify(data));
  }

  async function receive(input: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(Buffer.from(chunk));
    const signed = signedRequest.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const header = protectedHeader.parse(decode(signed.protected));
    const key = header.jwk ?? (header.kid === baseUrl + '/account' ? account : undefined);
    if (!key || !nonces.delete(header.nonce) || header.url !== baseUrl + input.url ||
        !verify('sha256', Buffer.from(`${signed.protected}.${signed.payload}`),
          { key: createPublicKey({ key, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signed.signature, 'base64url'))) {
      throw new Error('Invalid ACME JWS.');
    }
    if (input.url === '/new-account') {
      if (account && JSON.stringify(account) !== JSON.stringify(key)) throw new Error('ACME account key changed.');
      account = key;
      thumbprint = createHash('sha256').update(JSON.stringify(key)).digest('base64url');
    }
    return signed.payload ? decode(signed.payload) : null;
  }

  async function handle(input: IncomingMessage, response: ServerResponse): Promise<void> {
    if (input.method === 'GET' && input.url === '/directory') {
      return send(response, 200, { newNonce: baseUrl + '/nonce', newAccount: baseUrl + '/new-account', newOrder: baseUrl + '/new-order' });
    }
    if (input.method === 'HEAD' && input.url === '/nonce') return send(response, 200);
    const payload = await receive(input);
    if (input.url === '/new-account') {
      z.object({ contact: z.array(z.string()), termsOfServiceAgreed: z.literal(true) }).parse(payload);
      return send(response, 201, { status: 'valid' }, '/account');
    }
    if (input.url === '/new-order') {
      const id = String(++orderAttempts);
      if (id === '1') await holdFirstOrder;
      if (rejectOrders) return send(response, 400, { type: 'urn:ietf:params:acme:error:rejectedIdentifier', detail: 'Fixture declines this order' });
      const names = orderInput.parse(payload).identifiers.map(({ value }) => value);
      if (names.length !== 2 || !names.includes(controlHost) || !names.includes(previewHost)) throw new Error('SAN names are incomplete.');
      orders.set(id, { challenges: names.map(host => ({ host, token: randomBytes(18).toString('base64url'), proven: false })) });
      return send(response, 201, {
        status: 'pending', authorizations: names.map((_, index) => `${baseUrl}/authorization/${id}/${index}`), finalize: `${baseUrl}/finalize/${id}`,
      }, `/order/${id}`);
    }

    const [, resource, id, index] = (input.url ?? '').split('/');
    const order = orders.get(id ?? '');
    if (!order) throw new Error('Unknown fixture order.');
    if (resource === 'finalize') {
      if (order.challenges.some(challenge => !challenge.proven)) throw new Error('Unverified authorization.');
      const { csr } = z.object({ csr: z.string() }).parse(payload);
      order.certificate = await authority.issueCsr(csr, order.challenges.map(challenge => challenge.host), days);
      return send(response, 200, { status: 'valid', certificate: `${baseUrl}/certificate/${id}` });
    }
    if (resource === 'certificate') return send(response, 200, order.certificate);
    const challenge = order.challenges[Number(index)];
    if (!challenge) throw new Error('Unknown fixture challenge.');
    if (resource === 'challenge' && payload !== null) {
      const proof = await request(challengePort, {
        path: `/.well-known/acme-challenge/${challenge.token}`, headers: { Host: challenge.host },
      });
      if (proof.status !== 200 || proof.body !== `${challenge.token}.${thumbprint}`) throw new Error('HTTP-01 proof did not match.');
      challenge.proven = true;
      checks.push(challenge.host);
    }
    const status = challenge.proven ? 'valid' : 'pending';
    const record = { type: 'http-01', url: `${baseUrl}/challenge/${id}/${index}`, token: challenge.token, status };
    if (resource === 'authorization') return send(response, 200, {
      identifier: { type: 'dns', value: challenge.host }, status, challenges: [record],
    });
    if (resource === 'challenge') return send(response, 200, record);
    throw new Error('Unknown fixture ACME route.');
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      failure = error instanceof Error ? error.message : 'CA fixture rejected the request.';
      send(response, 400, { type: 'urn:ietf:params:acme:error:malformed', detail: failure });
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture requires a port.');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    directoryUrl: baseUrl + '/directory', checks,
    attempts: () => orderAttempts, failure: () => failure,
    releaseOrder,
    rejectOrders: (reject: boolean) => { rejectOrders = reject; },
    setValidityDays: (value: number) => { days = value; },
    async close() {
      releaseOrder();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}
