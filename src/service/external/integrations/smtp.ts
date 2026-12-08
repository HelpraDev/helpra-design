import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import type SMTPConnection from 'nodemailer/lib/smtp-connection';
import { mailFailureCodeSchema } from '../../../contracts/external-account.js';
import { DesignError } from '../../../contracts/design-error.js';
import type { SmtpInput } from '../../../contracts/external-integrations.js';
import type { MailDelivery } from '../account-protocol.js';
import { renderExternalMail } from '../mail-content.js';
import type { CheckMailClaim, MailSendResult } from '../mail-outbox.js';
import { externalEmail } from '../accounts.js';
import { integrationTls, networkUnavailable, secureIntegrationSocket, withinNetworkDeadline, type IntegrationNetwork } from './network.js';

type Credentials = Omit<SmtpInput, 'secret'> & { secret: string | null };
type Message = ReturnType<typeof renderExternalMail> & { recipient: string; messageId: string };
const localSmtpName = 'helpra-design.local';
const namedMailbox = /^([^<>]+) +<([^<>]+)>$/u;
const messageKeyFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const headerControls = /\p{Cc}/u;

function smtpHostname(value: string | undefined): string | undefined {
  if (!value || /[\s\p{C}\\/:@%[\]?#]/u.test(value)) return;
  const domain = domainToASCII(value).toLowerCase().replace(/\.$/u, '');
  if (domain.length <= 253 && domain.includes('.') && !isIP(domain) &&
      domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) return domain;
}

function smtpName(domain: string | undefined, controlOrigin: string): string {
  const origin = /[\s\p{C}]/u.test(controlOrigin) ? null : URL.parse(controlOrigin);
  return smtpHostname(domain) ?? smtpHostname(origin?.hostname) ?? localSmtpName;
}

export function smtpIdentity(from: string, controlOrigin: string): string {
  return smtpName(normalizedMailbox(from)?.domain, controlOrigin);
}

function deliveryMessageId({ id, messageKey, messageId }: MailDelivery, domain: string): string {
  if (!messageKeyFormat.test(id) || (messageKey !== id && messageKey !== `<${id}@${localSmtpName}>`)) {
    throw new DesignError('invalid_payload', 'The email Message-ID is invalid.');
  }
  if (messageId === undefined) return `<${id}@${domain}>`;
  const savedDomain = messageId.slice(id.length + 2, -1);
  if (smtpHostname(savedDomain) !== savedDomain || messageId !== `<${id}@${savedDomain}>`) {
    throw new DesignError('invalid_payload', 'The saved email Message-ID is invalid.');
  }
  return messageId;
}

function normalizedMailbox(value: string) {
  if (headerControls.test(value)) return;
  const named = namedMailbox.exec(value);
  const email = externalEmail(named?.[2] ?? value);
  if (!email) return;
  // Keep the local part as entered. Only the domain is internationalized for transport.
  const domain = email.key.slice(email.key.indexOf('@') + 1);
  const address = email.display.slice(0, email.display.indexOf('@')) + '@' + domain;
  return { name: named?.[1]?.trim() ?? '', address, domain };
}

function mailbox(value: string) {
  rejectHeaderControls(value);
  const parsed = normalizedMailbox(value);
  if (!parsed) throw new DesignError('invalid_email', 'Enter a valid email.');
  return parsed;
}

function rejectHeaderControls(value: string): void {
  if (headerControls.test(value)) throw new DesignError('invalid_payload', 'The email header is invalid.');
}

function canonicalMimeText(value: string): string {
  // MIME text uses CRLF before transfer encoding, independently of SMTP framing.
  return value.replace(/\r\n?|\n/gu, '\r\n');
}

function smtpFailure(error: unknown): DesignError {
  if (error instanceof DesignError) return error;
  if (error instanceof Error) {
    if ('responseCode' in error && typeof error.responseCode === 'number') {
      if (error.responseCode >= 400 && error.responseCode < 500) {
        return new DesignError('smtp_temporary_unavailable', 'The SMTP server temporarily refused delivery.');
      }
    }
    const code = 'code' in error && error.code;
    if (code === 'EAUTH') return new DesignError('smtp_credentials', 'The SMTP server rejected the credentials.');
    if (code === 'ETLS' || code === 'EREQUIRETLS') return new DesignError('smtp_tls', 'The SMTP server did not establish trusted TLS.');
    if ('responseCode' in error && typeof error.responseCode === 'number' && error.responseCode >= 500) {
      return new DesignError('smtp_delivery_rejected', 'The SMTP server refused delivery.');
    }
  }
  return networkUnavailable();
}

function inSmtpSession<T>(client: SMTPConnection, ready: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    client.on('error', reject);
    client.once('end', () => reject(networkUnavailable()));
    client.connect(error => {
      if (error) reject(error);
      else void ready().then(resolve, reject);
    });
  });
}

async function smtpRequest(network: IntegrationNetwork, settings: Credentials, signal: AbortSignal,
  from: ReturnType<typeof mailbox>, name: string, message?: Message, checkClaim?: CheckMailClaim): Promise<number | undefined | null> {
  if (message) {
    rejectHeaderControls(message.subject);
    rejectHeaderControls(message.messageId);
  }
  const { default: Connection } = await import('nodemailer/lib/smtp-connection');
  const { default: MailComposer } = await import('nodemailer/lib/mail-composer');
  const { host, port, tlsPolicy, login, secret } = settings;
  const to = message && mailbox(message.recipient);
  const mime = message && to && new MailComposer({
    from, to, subject: message.subject, messageId: message.messageId, textEncoding: 'base64',
    text: canonicalMimeText(message.text), html: canonicalMimeText(message.html),
    disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  const implicit = tlsPolicy === 'implicit';
  const target = { kind: 'smtp' as const, hostname: host, port };
  const timeout = network.timeoutMs ?? 10_000;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let socket;
  try {
    socket = implicit ? await secureIntegrationSocket(network, target, deadline) : await network.open(target, deadline);
  } catch (error) { throw smtpFailure(error); }

  const client = new Connection({
    host, port, connection: socket, secure: implicit, secured: implicit, requireTLS: !implicit, tls: integrationTls(network, host),
    connectionTimeout: timeout, greetingTimeout: timeout, socketTimeout: timeout,
    name, logger: false, debug: false, transactionLog: false,
  });
  try {
    return await withinNetworkDeadline(deadline, () => inSmtpSession(client, async () => {
      if (login && secret !== null && client.allowsAuth) await new Promise<void>((resolve, reject) =>
        client.login({ credentials: { user: login, pass: secret } }, error => error ? reject(error) : resolve()));
      if (!message || !to || !mime) return;
      // SMTPConnection.send starts the envelope immediately on this authenticated session.
      if (checkClaim && !await checkClaim(message.messageId)) return null;
      deadline.throwIfAborted();
      const info = await new Promise<SMTPConnection.SentMessageInfo>((resolve, reject) =>
        client.send({ from: from.address, to: [to.address] }, mime.createReadStream(), (error, result) => error ? reject(error) : resolve(result)));
      const code = /^([2-5]\d{2})(?:[ -]|$)/u.exec(info.response)?.[1];
      return code === undefined ? undefined : Number(code);
    }), () => client.close());
  } catch (error) {
    throw smtpFailure(error);
  } finally {
    client.close();
    socket.destroy();
  }
}

export async function verifySmtp(network: IntegrationNetwork, settings: Credentials, signal: AbortSignal, controlOrigin: string): Promise<void> {
  const from = mailbox(settings.from);
  await smtpRequest(network, settings, signal, from, smtpName(from.domain, controlOrigin));
}

export async function sendSmtpTest(network: IntegrationNetwork, settings: Credentials, recipient: string, signal: AbortSignal,
  controlOrigin: string): Promise<void> {
  const from = mailbox(settings.from);
  const name = smtpName(from.domain, controlOrigin);
  await smtpRequest(network, settings, signal, from, name, {
    ...renderExternalMail({ purpose: 'smtp_test' }), recipient, messageId: `<${randomUUID()}@${name}>`,
  });
}

export async function deliverSmtp(network: IntegrationNetwork, settings: Credentials, message: MailDelivery, signal: AbortSignal,
  controlOrigin: string, checkClaim?: CheckMailClaim): Promise<MailSendResult> {
  let messageId: string | undefined;
  const log = (status: string, detail: { responseCode?: number; errorCode?: string } = {}) =>
    console.info(JSON.stringify({ event: 'smtp_delivery', outboxId: messageKeyFormat.test(message.id) ? message.id : undefined,
      messageId, status, ...detail }));
  try {
    const from = mailbox(settings.from);
    const name = smtpName(from.domain, controlOrigin);
    messageId = deliveryMessageId(message, name);
    const responseCode = await smtpRequest(network, settings, signal, from, name, {
      ...renderExternalMail(message), recipient: message.recipient, messageId,
    }, checkClaim);
    if (responseCode === null) return 'failed';
    log('sent', { responseCode });
    return 'sent';
  } catch (error) {
    const failure = mailFailureCodeSchema.safeParse(error instanceof DesignError ? error.code : undefined).data;
    const result = failure === 'integration_network_unavailable' || failure === 'smtp_temporary_unavailable' ? 'retry' : 'failed';
    log(result, { errorCode: failure ?? 'delivery_failed' });
    return failure ? { result, failure } : result;
  }
}
