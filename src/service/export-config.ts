import path from 'node:path';
import { z } from 'zod';
import { DesignError } from '../contracts/common.js';
import type { ExportSpaceConfig } from '../source-export/space.js';

const configuration = z.object({
 DESIGN_SOURCE_EXPORT_DIR: z.string().min(1).optional(),
 DESIGN_SOURCE_EXPORT_QUOTA_BYTES: z.coerce.number().int().safe().positive().optional(),
 DESIGN_SOURCE_EXPORT_UPDATER_RESERVE_BYTES: z.coerce.number().int().safe().positive().optional(),
 DESIGN_SOURCE_EXPORT_SAFETY_FLOOR_BYTES: z.coerce.number().int().safe().positive().optional(),
 DESIGN_SOURCE_EXPORT_SAFETY_INODES: z.coerce.number().int().safe().positive().optional(),
});

export function readExportConfiguration(environment: NodeJS.ProcessEnv): ExportSpaceConfig | undefined {
 const parsed = configuration.parse(environment);
 const { DESIGN_SOURCE_EXPORT_DIR: directory, DESIGN_SOURCE_EXPORT_QUOTA_BYTES: quotaBytes, DESIGN_SOURCE_EXPORT_UPDATER_RESERVE_BYTES: updaterReserveBytes, DESIGN_SOURCE_EXPORT_SAFETY_FLOOR_BYTES: safetyFloorBytes, DESIGN_SOURCE_EXPORT_SAFETY_INODES: safetyInodes } = parsed;
 const values = [directory, quotaBytes, updaterReserveBytes, safetyFloorBytes, safetyInodes];
 if (!values.some(value => value !== undefined)) return undefined;
 if (!directory || !path.isAbsolute(directory) || !quotaBytes || !updaterReserveBytes || !safetyFloorBytes || !safetyInodes) throw new DesignError('invalid_input', 'Source export requires a separate absolute spool and explicit storage limits');
 return { directory, quotaBytes, updaterReserveBytes, safetyFloorBytes, safetyInodes };
}
