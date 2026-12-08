export type UpdatePresentation = 'toast' | 'pill' | 'dismissed';
type Preference = 'seen' | 'dismissed';
const remembered = new Set<string>();

function key(version: string, preference: Preference): string {
  return `helpra-design:update:${version}:${preference}`;
}

function read(version: string, preference: Preference): boolean {
  const name = key(version, preference);
  try { return remembered.has(name) || localStorage.getItem(name) === '1'; }
  catch { return remembered.has(name); }
}

export function rememberUpdate(version: string, preference: Preference): void {
  const name = key(version, preference);
  remembered.add(name);
  try { localStorage.setItem(name, '1'); }
  catch { /* The notice can still be dismissed in this document. */ }
}

export function updatePresentation(version: string): UpdatePresentation {
  if (read(version, 'dismissed')) return 'dismissed';
  return read(version, 'seen') ? 'pill' : 'toast';
}
