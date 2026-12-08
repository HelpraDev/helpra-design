import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';
import { integrationFixtureNetwork } from './external-integration-network.js';
import { freePort } from './external-network.js';

export const smtpHost = 'smtp.example.test';
export const smtpPassword = 'synthetic-smtp-secret-657c0865';
export const smtpLogin = 'example-login';
export const smtpFrom = 'Helpra Design <design@example.test>';
type Receive = { recipient: string; from: string; messageId: string; raw: string; secure: boolean; ehlo: string };

export function smtpAlternatives(raw: string): { text: string; html: string } {
  assert.doesNotMatch(raw, /(?<!\r)\n|\r(?!\n)/u);
  const [headers = '', ...body] = raw.split('\r\n\r\n');
  assert.match(headers, /^MIME-Version: 1\.0\r?$/imu);
  assert.match(headers, /^Subject: =\?UTF-8\?[BQ]\?/imu);
  const boundary = /^Content-Type: multipart\/alternative;\s*boundary="([^"\r\n]+)"/imu.exec(headers)?.[1];
  assert.ok(boundary, 'Missing multipart/alternative boundary');
  assert.match(boundary, /^[a-z0-9'()+_,./:=?-]{1,70}$/iu);
  const [preamble = '', plainPart = '', htmlPart = '', closing = '', ...extra] = body.join('\r\n\r\n').split(`--${boundary}`);
  assert.equal(preamble.trim(), '');
  assert.equal(closing.trim(), '--');
  assert.equal(extra.length, 0);
  const decode = (part: string, contentType: string) => {
    const [partHeaders = '', data = ''] = part.trim().split('\r\n\r\n');
    assert.ok(partHeaders.split('\r\n').includes(`Content-Type: ${contentType}; charset=utf-8`));
    assert.ok(partHeaders.split('\r\n').includes('Content-Transfer-Encoding: base64'));
    for (const line of data.split('\r\n')) assert.match(line, /^[a-z0-9+/=]{1,76}$/iu);
    const decoded = Buffer.from(data, 'base64').toString('utf8');
    assert.doesNotMatch(decoded, /(?<!\r)\n|\r(?!\n)/u, 'Decoded text line breaks must be CRLF');
    return decoded.replaceAll('\r\n', '\n').trimEnd();
  };
  return { text: decode(plainPart, 'text/plain'), html: decode(htmlPart, 'text/html') };
}

export async function smtpServerFixture(options: { implicit?: boolean; refuseTls?: boolean; beforeAuth?: (id: string) => Promise<void> } = {}) {
  const rig = await integrationFixtureNetwork([smtpHost]);
  const messages: Receive[] = [];
  const attempts: Receive[] = [];
  const failures = new Map<string, number[]>();
  const closed = new Set<string>();
  let authCount = 0;
  let mailFromCount = 0;
  const server = new SMTPServer({
    ...rig.tls, secure: options.implicit, disabledCommands: options.refuseTls ? ['STARTTLS'] : [],
    disableReverseLookup: true, authMethods: ['PLAIN', 'LOGIN'], logger: false,
    onAuth(auth, session, done) {
      authCount++;
      if (session.secure && auth.username === smtpLogin && auth.password === smtpPassword) {
        void Promise.resolve(options.beforeAuth?.(session.id)).then(() => done(null, { user: smtpLogin }), done);
        return;
      }
      done(Object.assign(new Error('Rejected login'), { responseCode: 535 }));
    },
    onMailFrom(_address, _session, done) {
      mailFromCount++;
      done();
    },
    onClose(session) { closed.add(session.id); },
    onData(stream, session, done) {
      let raw = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => { raw += chunk; });
      stream.once('end', () => {
        const [headers] = raw.split('\r\n\r\n', 1);
        const message = { recipient: session.envelope.rcptTo[0]?.address ?? '', from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          messageId: /^Message-ID:\s*(\S+)/imu.exec(headers ?? '')?.[1] ?? '', raw, secure: session.secure,
          ehlo: session.hostNameAppearsAs };
        attempts.push(message);
        const error = failures.get(message.recipient)?.shift();
        if (error) done(Object.assign(new Error('Synthetic delivery refusal'), { responseCode: error }));
        else { messages.push(message); done(null, 'Queued in local fixture'); }
      });
    },
  });
  const port = await freePort();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  rig.map('smtp', smtpHost, port);
  return {
    network: rig.network,
    config: { host: smtpHost, port, tlsPolicy: options.implicit ? 'implicit' as const : 'starttls' as const,
      login: smtpLogin, from: smtpFrom, secret: smtpPassword },
    attempts, messages,
    authCount: () => authCount,
    mailFromCount: () => mailFromCount,
    closed: (id: string) => closed.has(id),
    refuse(recipient: string, ...codes: number[]) { failures.set(recipient, codes); },
    async close() { await new Promise<void>(resolve => server.close(() => resolve())); await rig.close(); },
  };
}
