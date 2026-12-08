import { z } from 'zod';
import { DesignError, jsonValueSchema } from '../contracts/common.js';
import type { System } from '../contracts/system.js';
import { MAX_DOCUMENT_BYTES } from '../contracts/design-system-skill.js';
import { planReaderDocuments } from '../project/design-system-documents.js';
import { decodeDesignSystemText } from '../project/design-system-transaction.js';
import { isForbiddenSourcePath, isMissing, readProjectFile } from '../project/paths.js';
import type { FileCache } from '../project/file-cache.js';
import { designSystemInventory } from '../publication/digests.js';

import { admitSystemBrowserMembers, canonicalBrowserDocuments, SYSTEM_BROWSER_JSON_BYTES, type SystemBrowserMode } from './browser-inventory.js';
export { admitSystemBrowserMembers, browserPreviewPath, canonicalBrowserDocuments, SYSTEM_BROWSER_JSON_BYTES, type SystemBrowserMode } from './browser-inventory.js';

const systemBrowserText = {};
const readerText = {};
const componentIndexSchema = z.object({ components: z.array(z.object({
  name: z.string(), group: z.string().optional(), summary: z.string().optional(),
})).optional() });

export function parseBrowserJson(text: string) {
  try {
    return jsonValueSchema.parse(JSON.parse(text) as unknown);
  } catch {
    throw new DesignError('invalid_input', 'Design system browser configuration is invalid JSON');
  }
}

export function browserManifestInfo(data: unknown) {
  return componentIndexSchema.parse(data && typeof data === 'object' ? data : {});
}

export function browserFoundationPaths(system: System): string[] {
  return [...new Set([system.tokens.foundation?.replace(/^design-system\//, ''), 'tokens/foundation.tokens.json'])]
    .filter((file): file is string => Boolean(file) && !isForbiddenSourcePath(file ?? ''));
}

export function checkExternalReaderInventory(system: System, members: ReadonlyMap<string, number>) {
  const foundation = browserFoundationPaths(system).find(file => members.has(file));
  if (foundation !== undefined && (members.get(foundation) ?? 0) > SYSTEM_BROWSER_JSON_BYTES) {
    throw new DesignError('resource_limit', 'Reader configuration exceeds its limit');
  }
  return planReaderDocuments(system, members);
}

export async function readBrowserFoundation(system: System, readText: (file: string) => Promise<string | undefined>) {
  for (const file of browserFoundationPaths(system)) {
    const text = await readText(file);
    if (text !== undefined) return parseBrowserJson(text);
  }
}

/** Inspect member sizes before reading the browser configuration, without hashing assets. */
export async function validateBrowserConfiguration(root: string, system: System,
  { mode, cache }: { mode: SystemBrowserMode; cache?: FileCache },
): Promise<void> {
  const inventory = await designSystemInventory(root, admitSystemBrowserMembers(system, mode));
  const documents = mode === 'external' ? checkExternalReaderInventory(system, inventory) : [];
  const { manifest, tokens } = canonicalBrowserDocuments(system);
  const readText = (file: string, utf8 = false, maxBytes = SYSTEM_BROWSER_JSON_BYTES) => readProjectFile(root, file, {
    requireCanonicalRoot: true, maxBytes, expectedSize: inventory.get(file),
    memo: cache && { cache, key: utf8 ? readerText : systemBrowserText },
  }, bytes => utf8 ? decodeDesignSystemText(bytes, file) : bytes.toString('utf8')).catch(error => {
    if (!isMissing(error) || inventory.has(file)) throw error;
    return undefined;
  });
  const manifestText = await readText(manifest);
  if (manifestText !== undefined) browserManifestInfo(parseBrowserJson(manifestText));
  const tokensText = await readText(tokens);
  if (tokensText !== undefined) parseBrowserJson(tokensText);
  if (mode === 'external') {
    await readBrowserFoundation(system, file => readText(file, true));
    if (inventory.has('tokens.css')) await readText('tokens.css', true);
    for (const { doc, readMarkdown } of documents) {
      if (readMarkdown) await readText(doc.docPath, true, MAX_DOCUMENT_BYTES);
    }
  }
}
