import { describe, expect, test } from 'vitest';
import { assertExportCapacity, roundedAllocation, type ExportCapacity } from '../../src/source-export/capacity.js';

const base: ExportCapacity = {
 quotaBytes: 1000, usedBytes: 400, reservedBytes: 100, additionalBytes: 300,
 availableBytes: 650, updaterReserveBytes: 150, safetyFloorBytes: 100,
 availableInodes: 15, reservedInodes: 2, additionalInodes: 10, safetyInodes: 3,
};

describe('portable export disk admission accounting', () => {
 test('already allocated bytes are counted against quota, not deducted from free twice', () => {
  expect(() => assertExportCapacity(base)).not.toThrow();
  expect(() => assertExportCapacity({ ...base, availableBytes: 649 })).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
  expect(() => assertExportCapacity({ ...base, quotaBytes: 799 })).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
 });
 test('reserves and fresh inode availability both gate admission', () => {
  expect(() => assertExportCapacity({ ...base, availableInodes: 14 })).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
  expect(() => assertExportCapacity({ ...base, updaterReserveBytes: 151 })).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
  expect(() => assertExportCapacity({ ...base, additionalBytes: Number.MAX_SAFE_INTEGER })).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
 });
 test('block rounding never admits a partial or non-integer allocation', () => {
  expect(roundedAllocation(4097, 4096)).toBe(8192);
  expect(roundedAllocation(0, 4096)).toBe(0);
  expect(() => roundedAllocation(1, 0)).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
  expect(() => roundedAllocation(Number.MAX_SAFE_INTEGER, 4096)).toThrowError(expect.objectContaining({ code: 'export_storage_busy' }));
 });
});
