import { DesignError } from './common.js';
import type { ServiceMode } from './service.types.js';

export function isPrivateHost(hostname: string): boolean {
 const [a, b] = hostname.split('.').map(Number);
 return ['localhost', '[::1]'].includes(hostname) || (a === 127 || a === 10 || a === 192 && b === 168 ||
  a === 172 && b !== undefined && b >= 16 && b <= 31 || a === 100 && b !== undefined && b >= 64 && b <= 127) &&
  /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

function isExternalHostname(hostname: string): boolean {
 const labels = hostname.split('.');
 return hostname.length <= 253 && labels.length > 1 && !/\.(?:localhost|local)$/.test(hostname)
  && !/^\d+$/.test(labels.at(-1) ?? '')
  && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

export function validateOrigin(origin: string, mode: ServiceMode, allowPrivateHttp = false): void {
 let url: URL;
 try { url = new URL(origin); } catch { throw new DesignError('invalid_input', 'Invalid service origin'); }
 if (mode === 'external' && (!isExternalHostname(url.hostname) || url.port === '0')) {
  throw new DesignError('invalid_input', 'External origins require DNS hostnames and valid public ports');
 }
 const permitted = mode === 'local'
  ? url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  : url.protocol === 'https:' || mode === 'remote' && allowPrivateHttp && url.protocol === 'http:' && isPrivateHost(url.hostname);
 if (url.origin !== origin || !permitted) {
  throw new DesignError('invalid_input', mode === 'local' ? 'Preview and control origins must be loopback HTTP origins' : 'Server origins must be exact HTTPS origins');
 }
}

export function validateOrigins(origins: { controlOrigin: string; previewOrigin: string }, mode: ServiceMode, allowPrivateHttp = false): void {
 for (const origin of [origins.controlOrigin, origins.previewOrigin]) validateOrigin(origin, mode, allowPrivateHttp);
 const separateHosts = mode === 'remote' || mode === 'external';
 if (origins.controlOrigin === origins.previewOrigin ||
     separateHosts && new URL(origins.controlOrigin).hostname === new URL(origins.previewOrigin).hostname) {
  throw new DesignError('invalid_input', 'Preview must use a separate origin');
 }
}
