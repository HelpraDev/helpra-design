import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { devNull } from 'node:os';
import { DesignError } from '../contracts/common.js';

const localAddresses = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) localAddresses.addSubnet(address, bits);

export function isPublicGitIpv4(address: string): boolean {
  return !localAddresses.check(address);
}

export async function publicGitOptions(repository: string) {
  const scp = /^([A-Za-z0-9_.-]+)@([A-Za-z0-9.-]+):([A-Za-z0-9_./-]+)$/.exec(repository);
  let url: URL;
  try { url = new URL(scp ? `ssh://${scp[1]}@${scp[2]}/${scp[3]}` : repository); }
  catch { throw new DesignError('invalid_input', 'Provide a public HTTPS or SSH repository URL'); }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!['https:', 'ssh:'].includes(url.protocol) || !/^[a-z0-9][a-z0-9.-]+$/.test(hostname)
    || url.protocol === 'ssh:' && url.username && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(url.username)
    || /(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(hostname)) {
    throw new DesignError('forbidden', 'Git repository must use a public HTTPS or SSH host');
  }
  const addresses = await lookup(hostname, { family: 4, all: true }).catch(() => []);
  const address = addresses[0]?.address;
  if (!address || addresses.some(item => !isPublicGitIpv4(item.address))) {
    throw new DesignError('forbidden', 'Git repository resolved outside the public IPv4 network');
  }
  if (url.protocol === 'https:') {
    return {
      args: ['-c', 'http.followRedirects=false', '-c', `http.curloptResolve=${url.hostname}:${url.port || 443}:${address}`],
      env: {},
    };
  }
  const ssh = ['ssh', '-F', `"${devNull}"`, '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
    '-oClearAllForwardings=yes', '-oForwardAgent=no', `-oHostName=${address}`, `-oHostKeyAlias=${hostname}`].join(' ');
  return { args: [], env: { GIT_SSH_COMMAND: ssh } };
}
