import { DesignError } from '../contracts/common.js';

/** All byte counts are allocations, rounded to the backing filesystem block size. */
export interface ExportCapacity {
 quotaBytes: number;
 usedBytes: number;
 reservedBytes: number;
 additionalBytes: number;
 availableBytes: number;
 updaterReserveBytes: number;
 safetyFloorBytes: number;
 availableInodes: number;
 reservedInodes: number;
 additionalInodes: number;
 safetyInodes: number;
}

export interface ExportWriteBudget {
 beforeWrite(bytes: number): Promise<void>;
 wrote(bytes: number): void;
 createInode(kind: 'file' | 'directory'): Promise<void>;
 finishFile(size: number): void;
}

export function roundedAllocation(bytes: number, blockSize: number): number {
 if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(blockSize) || blockSize < 1) throw new DesignError('export_storage_busy', 'Export storage accounting is unavailable');
 const rounded = Math.ceil(bytes / blockSize) * blockSize;
 if (!Number.isSafeInteger(rounded)) throw new DesignError('export_storage_busy', 'Export storage accounting is unavailable');
 return rounded;
}

/** `availableBytes` already excludes used bytes; never subtract those twice. */
export function assertExportCapacity(capacity: ExportCapacity): void {
 const values = Object.values(capacity);
 if (values.some(value => !Number.isSafeInteger(value) || value < 0)) throw new DesignError('export_storage_busy', 'Export storage accounting is unavailable');
 const plannedBytes = capacity.reservedBytes + capacity.additionalBytes;
 const quotaDemand = capacity.usedBytes + plannedBytes;
 const freeDemand = plannedBytes + capacity.updaterReserveBytes + capacity.safetyFloorBytes;
 const inodeDemand = capacity.reservedInodes + capacity.additionalInodes + capacity.safetyInodes;
 if (![plannedBytes, quotaDemand, freeDemand, inodeDemand].every(Number.isSafeInteger)
  || quotaDemand > capacity.quotaBytes || freeDemand > capacity.availableBytes || inodeDemand > capacity.availableInodes) {
  throw new DesignError('export_storage_busy', 'Insufficient reserved storage for a complete export');
 }
}
