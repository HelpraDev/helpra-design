import path from 'node:path';
import { z } from 'zod';
import { bridgeHashSchema } from '../../../contracts/bridge.js';
import { DesignError } from '../../../contracts/design-error.js';
import { ensurePrivateDirectory, readPrivateFile, writePrivateFile } from '../private-storage.js';
import { deliveryReportSchema, type BridgeWorkKey, type DeliveryReport } from './protocol.js';

const recordSchema = z.strictObject({ payloadHash: bridgeHashSchema, report: deliveryReportSchema });

export class BridgeJournal {
  private readonly directory: string;
  constructor(directory: string) { this.directory = path.join(directory, 'outcomes'); }

  private filename({ dispatchId, attempt }: BridgeWorkKey) {
    return path.join(this.directory, `${dispatchId}.${attempt}.json`);
  }

  async read(key: BridgeWorkKey): Promise<DeliveryReport | undefined> {
    await ensurePrivateDirectory(this.directory);
    const raw = await readPrivateFile(this.filename(key), 8192);
    if (!raw) return;
    const value = recordSchema.parse(JSON.parse(raw));
    if (value.payloadHash !== key.payloadHash) throw new DesignError('source_conflict', 'The saved bridge receipt has a different payload.');
    return value.report;
  }

  async save(key: BridgeWorkKey, report: DeliveryReport) {
    await ensurePrivateDirectory(this.directory);
    const value = recordSchema.parse({ payloadHash: key.payloadHash, report });
    await writePrivateFile(this.filename(key), JSON.stringify(value));
  }
}
