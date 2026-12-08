import { describe, expect, it } from 'vitest';
import { printProxyConfig } from './proxy-config.js';

describe('external proxy config generators', () => {
  it('pairs the public HTTPS origins with distinct loopback listeners in both configs', () => {
    const shared = ['--public-origin', 'https://studio.example.org:8443', '--proxy-control-port', '5410', '--proxy-preview-port', '5411'];
    const unit = printProxyConfig(['print-systemd', ...shared, '--bin', '/opt/helpra app/bin', '--user', 'design', '--state-dir', '/srv/helpra state']);
    expect(unit).toContain('User=design\n');
    expect(unit).toContain('ExecStart="/opt/helpra app/bin" start --external --state-dir "/srv/helpra state"');
    expect(unit).toContain('--proxy-control-port 5410 --proxy-preview-port 5411 --proxy-client-ip x-real-ip');
    expect(unit).toContain('ReadWritePaths="/srv/helpra state"');
    const caddy = printProxyConfig(['print-caddyfile', ...shared]);
    expect(caddy).toContain('strict_sni_host on');
    expect(caddy).toMatch(/https:\/\/studio\.example\.org:8443 \{\s+reverse_proxy 127\.0\.0\.1:5410/u);
    expect(caddy).toMatch(/https:\/\/preview\.studio\.example\.org:8443 \{\s+reverse_proxy 127\.0\.0\.1:5411/u);
    expect(caddy.match(/header_up X-Real-IP \{remote_host\}/gu)).toHaveLength(2);
    expect(caddy.match(/flush_interval -1/gu)).toHaveLength(2);
  });

  it.each([
    ['print-systemd', '--state-dir', '/'],
    ['print-systemd', '--bin', '/usr/bin/node\n'],
    ['print-systemd', '--user', 'root'],
    ['print-systemd', '--user', 'alice\n'],
    ['print-systemd', '--state-dir', '/tmp/%h'],
    ['print-caddyfile', '--public-origin', 'https://example.org/path'],
    ['print-caddyfile', '--proxy-control-port', '4311'],
    ['print-caddyfile', '--proxy-control-port', '65536'],
    ['print-caddyfile', '--user', 'design'],
    ['print-caddyfile', '--preview-origin', 'https://design.example.com'],
    ['print-caddyfile', '--proxy-control-port', '42', '--proxy-control-port', '44'],
  ])('rejects invalid config arguments %s %s %s', (...args) => {
    expect(() => printProxyConfig(args)).toThrow();
  });
});
