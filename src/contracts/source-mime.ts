const types: Readonly<Record<string, string>> = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', md: 'text/markdown', txt: 'text/plain', ts: 'text/plain', tsx: 'text/plain', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf' };
export function sourceMimeType(path: string): string {
 const extension = path.split('.').at(-1)?.toLowerCase() ?? '';
 return Object.hasOwn(types, extension) ? types[extension] ?? 'application/octet-stream' : 'application/octet-stream';
}
