import { posix } from 'node:path';
import { DesignError } from '../../contracts/design-error.js';
import { parseOptions, parseOrigins, proxyPort, proxyTransport } from '../external/config.js';

const stringOption = { type: 'string' } as const;
const unitOptions = {
  user: stringOption, 'state-dir': stringOption, bin: stringOption,
  'public-origin': stringOption, 'preview-origin': stringOption,
  'proxy-control-port': stringOption, 'proxy-preview-port': stringOption,
};

function invalid(message: string): never { throw new DesignError('invalid_input', message); }

function unitPath(value: string, flag: string): string {
  if (!value.startsWith('/') || value === '/' || posix.normalize(value) !== value ||
      value.endsWith('/') || /[^a-zA-Z0-9/_.+ -]/u.test(value)) {
    invalid(`--${flag} requires an absolute normalized Linux path containing letters, digits, spaces, or /_.+-.`);
  }
  return value;
}

function caddySite(origin: string, port: number): string {
  return `${origin} {
	reverse_proxy 127.0.0.1:${port} {
		header_up X-Real-IP {remote_host}
		flush_interval -1
	}
}`;
}

export function printProxyConfig([command, ...args]: string[]): string {
  if (command !== 'print-caddyfile' && command !== 'print-systemd') invalid('Use external print-systemd or external print-caddyfile.');
  const { values, positionals } = parseOptions(args, unitOptions);
  if (command === 'print-caddyfile' && [values.user, values.bin, values['state-dir']].some(value => value !== undefined)) {
    invalid('--user, --state-dir and --bin apply only to print-systemd.');
  }
  if (positionals.length) invalid('Unexpected argument to config generator.');
  const publicOrigin = values['public-origin'] ?? 'https://design.example.com';
  const origins = parseOrigins(publicOrigin, values['preview-origin']);
  const transport = proxyTransport({
    controlPort: proxyPort(values['proxy-control-port']), previewPort: proxyPort(values['proxy-preview-port']) });
  const { controlOrigin, previewOrigin } = origins;
  const { controlPort, previewPort } = transport;
  if (command === 'print-caddyfile') {
    return `{
	servers {
		strict_sni_host on
	}
}

${caddySite(controlOrigin, controlPort)}

${caddySite(previewOrigin, previewPort)}
`;
  }
  const { user = 'helpra-design', 'state-dir': dir = '/var/lib/helpra-design', bin = '/usr/local/bin/helpra-design' } = values;
  if (!/^[a-z_]/u.test(user) || /[^a-z0-9_-]/u.test(user) || user.length > 31 || user === 'root') {
    invalid('--user requires an unprivileged Linux account name.');
  }
  const state = unitPath(dir, 'state-dir');
  const executable = unitPath(bin, 'bin');
  const inTemp = [executable, state].some(path => /^\/(?:var\/)?tmp(?:\/|$)/u.test(path));
  return `# Before first start, create the service account if needed and initialize its private state:
#   sudo useradd --system --home-dir "${state}" --shell /usr/sbin/nologin ${user}
#   sudo install -d -m 0700 -o ${user} "${state}"
#   sudo -u ${user} "${executable}" admin init --state-dir "${state}"
[Unit]
Description=Helpra Design external service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
UMask=0077
ExecStart="${executable}" start --external --state-dir "${state}" --tls-mode proxy --public-origin ${controlOrigin} --preview-origin ${previewOrigin} --proxy-control-port ${controlPort} --proxy-preview-port ${previewPort} --proxy-client-ip x-real-ip
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
PrivateTmp=${inTemp ? 'false' : 'true'}
ReadWritePaths="${state}"

[Install]
WantedBy=multi-user.target
`;
}
