import { DesignError } from '../contracts/common.js';
export interface RenderBudget { pixels: number; exportTargets: number; exportBytes: number }
export function assertPixels(width: number, height: number, scale: number, limit?: number): void {
 if (limit !== undefined && (!Number.isFinite(width * height * scale * scale) || Math.ceil(width * scale) * Math.ceil(height * scale) > limit)) throw new DesignError('resource_limit', 'Capture exceeds the output pixel budget; reduce dimensions or scale', { retryable: true });
}
export function assertExportBytes(size: number, limit?: number): void {
 if (limit !== undefined && size > limit) throw new DesignError('resource_limit', 'Export exceeds the byte budget; select fewer artboards', { retryable: true });
}
