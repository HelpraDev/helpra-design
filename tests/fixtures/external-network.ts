import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders, type RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import path from 'node:path';
import { TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPrivateFile, ensurePrivateDirectory } from '../../src/service/external/private-storage.js';

const exec = promisify(execFile);
export const cli = fileURLToPath(new URL('../../bin/helpra-design.mjs', import.meta.url));
export const controlHost = 'design.company.com';
export const previewHost = 'preview.design.company.com';
export const admin = { name: 'Fixture Admin', email: 'admin@example.test', password: 'Изолированный 🔒 пароль 2026' };

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture requires a TCP server.');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

export async function makeTestAuthority(directory: string) {
  const caCert = path.join(directory, 'ca.pem');
  const caKey = path.join(directory, 'ca-key.pem');
  await exec('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-subj', '/CN=Helpra Design isolated test CA', '-days', '30', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', caKey, '-out', caCert]);
  const ca = await readFile(caCert, 'utf8');

  async function sign(csr: string, hosts: readonly string[], days: number, directory: string, format = 'PEM') {
    const ext = path.join(directory, 'extensions.cnf');
    const cert = path.join(directory, 'cert.pem');
    await writeFile(ext, `subjectAltName=${hosts.map(host => `DNS:${host}`).join(',')}\nextendedKeyUsage=serverAuth\n`);
    await exec('openssl', ['x509', '-req', '-inform', format, '-in', csr, '-CA', caCert, '-CAkey', caKey,
      '-set_serial', '0x' + randomBytes(12).toString('hex'), '-days', String(days), '-extfile', ext, '-out', cert]);
    return cert;
  }

  return {
    ca,
    async issue(hosts: readonly string[] = [controlHost, previewHost]) {
      const leaf = await mkdtemp(path.join(directory, 'leaf-'));
      const key = path.join(leaf, 'key.pem');
      const csr = path.join(leaf, 'request.pem');
      await exec('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
        '-subj', `/CN=${hosts[0]}`, '-keyout', key, '-out', csr]);
      const cert = await sign(csr, hosts, 7, leaf);
      const { stdout } = await exec('openssl', ['pkey', '-in', key, '-pubout', '-outform', 'DER'], { encoding: 'buffer' });
      const spki = createHash('sha256').update(stdout).digest('base64');
      return { cert, key, spki };
    },
    async issueCsr(encoded: string, hosts: readonly string[], days: number) {
      const leaf = await mkdtemp(path.join(directory, 'acme-'));
      const csr = path.join(leaf, 'request.der');
      await writeFile(csr, Buffer.from(encoded, 'base64url'));
      return readFile(await sign(csr, hosts, days, leaf, 'DER'), 'utf8');
    },
  };
}

export async function writeAdminFixture(directory: string, contents = admin): Promise<string> {
  const secretDirectory = path.join(directory, 'bootstrap-secrets');
  await ensurePrivateDirectory(secretDirectory);
  const filename = path.join(secretDirectory, 'bootstrap-admin.json');
  await createPrivateFile(filename, JSON.stringify(contents));
  return filename;
}

export async function request(port: number, options: Omit<RequestOptions, 'headers'> & {
  headers?: OutgoingHttpHeaders; ca?: string; servername?: string; body?: string;
}) {
  const { body, headers, ...requestOptions } = options;
  return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string; bytes: Buffer; certificate?: string }>((resolve, reject) => {
    const transport = options.ca ? httpsRequest : httpRequest;
    const request = transport({ hostname: '127.0.0.1', port, agent: false, ...requestOptions,
      headers: { ...(body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }),
        ...Object.fromEntries(Object.entries(headers ?? {}).filter(([, value]) => value !== undefined)) },
    }, response => {
      const certificate = response.socket instanceof TLSSocket ? response.socket.getPeerX509Certificate()?.fingerprint256 : undefined;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.once('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body: bytes.toString('utf8'), bytes, certificate });
      });
      response.once('error', reject);
    });
    request.once('error', reject);
    request.setTimeout(options.timeout ?? 5000, () => request.destroy(new Error('Fixture HTTP request timed out.')));
    request.end(body);
  });
}

export async function stopCli(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  const backup = setTimeout(() => child.kill('SIGKILL'), 4000);
  try { await exited; } finally { clearTimeout(backup); }
}

export async function launchCli(args: string[], env = process.env): Promise<ChildProcess> {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise<void>((resolve, reject) => {
      let error = '';
      child.stderr.on('data', (chunk: Buffer) => { error = (error + chunk.toString('utf8')).slice(-4096); });
      const failed = () => { clearTimeout(timer); reject(new Error(error || 'External fixture exited before ready.')); };
      const timer = setTimeout(failed, 20_000);
      child.once('error', failed);
      child.once('exit', failed);
      child.stdout.once('data', (chunk: Buffer) => {
        clearTimeout(timer);
        if (!chunk.toString('utf8').includes('"event":"ready"')) return failed();
        resolve();
      });
    });
    return child;
  } catch (error) {
    await stopCli(child);
    throw error;
  }
}
