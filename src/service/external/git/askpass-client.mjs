import { createConnection } from 'node:net';

const service = new URL('../../', import.meta.url);
if (service.pathname.endsWith('/dist/service/')) await import(new URL('application-slot-lease.js', service).href);

const address = process.env.HELPRA_ASKPASS_PIPE;
const capability = process.env.HELPRA_ASKPASS_CAPABILITY;
const prompt = process.argv[2];
if (!address || !capability || !prompt) process.exit(1);

const socket = createConnection(address);
socket.on('connect', () => socket.end(JSON.stringify({ capability, prompt })));
socket.on('error', () => process.exit(1));
socket.setTimeout(5000, () => socket.destroy());
socket.on('data', bytes => process.stdout.write(bytes));
