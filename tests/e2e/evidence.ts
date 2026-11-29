import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { TestInfo } from '@playwright/test';

export async function saveEvidence(testInfo: TestInfo, name: string, bytes: Uint8Array, metadata: unknown): Promise<void> {
  if (!/^[a-z0-9.-]+$/.test(name)) throw new Error('Evidence requires an owned plain filename');
  const directory = process.env.DESIGN_ACCEPTANCE_EVIDENCE_DIR ?? testInfo.outputPath('evidence');
  await mkdir(directory, { recursive: true });
  const target = join(directory, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, bytes);
  await rename(temporary, target);
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const sidecar = `${target}.json`;
  const metadataTemporary = `${sidecar}.${randomUUID()}.tmp`;
  await writeFile(metadataTemporary, JSON.stringify({ test: testInfo.title, sha256: digest, bytes: bytes.length, metadata }, null, 2));
  await rename(metadataTemporary, sidecar);
}
