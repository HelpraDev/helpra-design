import { DesignError } from '../contracts/common.js';

export const TOPOLOGY_PAGE_BYTES = 512 * 1024;
const continuationReserve = 4096;
/** Count JSON-escaped UTF-8 bytes without assembling an oversized response. */
export function jsonByteBound(value: unknown, budget: number): number {
  let used = 0;
  function string(value: string) {
    used += 2;
    for (let index = 0; index < value.length && used <= budget; index++) {
      const code = value.charCodeAt(index);
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) used += 2;
      else if (code < 32) used += 6;
      else if (code < 128) used++;
      else if (code < 2048) used += 2;
      else if (code < 0xd800 || code > 0xdfff) used += 3;
      else if (code < 0xdc00 && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {
        used += 4;
        index++;
      } else used += 6;
    }
  }
  function visit(item: unknown) {
    if (used > budget) return;
    if (typeof item === 'string') { string(item); return; }
    if (item === null || item === undefined || typeof item === 'number' && !Number.isFinite(item)) { used += 4; return; }
    if (typeof item === 'boolean') { used += item ? 4 : 5; return; }
    if (typeof item === 'number') { used += String(item).length; return; }
    if (Array.isArray(item)) {
      used += 2;
      let first = true;
      for (const element of item) {
        if (!first) used++;
        first = false;
        visit(element);
        if (used > budget) break;
      }
    } else if (typeof item === 'object' && item) {
      used += 2;
      let first = true;
      for (const [key, element] of Object.entries(item)) {
        if (element === undefined) continue;
        used += first ? 1 : 2;
        first = false;
        visit(key);
        visit(element);
        if (used > budget) break;
      }
    }
  }
  visit(value);
  return used;
}

export function boundedTopologyEntries<T>(metadata: unknown, entries: readonly T[], weight: (entry: T) => unknown,
  minimize: (entry: T, fits: (candidate: T) => boolean) => T): T[] {
  const ceiling = TOPOLOGY_PAGE_BYTES - continuationReserve;
  let remaining = ceiling - jsonByteBound(metadata, ceiling);
  if (remaining < 0) throw new DesignError('resource_limit', 'Topology metadata exceeds the response budget');
  const selected: T[] = [];
  for (const entry of entries) {
    const bytes = 1 + jsonByteBound(weight(entry), remaining);
    if (bytes <= remaining) { remaining -= bytes; selected.push(entry); continue; }
    if (selected.length) break;
    const fits = (candidate: T) => jsonByteBound(weight(candidate), remaining) < remaining;
    const minimal = minimize(entry, fits);
    if (!fits(minimal)) throw new DesignError('resource_limit', 'A topology descriptor exceeds the response budget');
    selected.push(minimal);
    break;
  }
  return selected;
}
