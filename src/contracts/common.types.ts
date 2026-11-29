import type { z } from 'zod';
import type { changeScopeSchema, coverageSchema, diagnosticSchema, rectSchema, viewportSchema } from './common.schemas.js';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type Diagnostic = z.infer<typeof diagnosticSchema>;
export type Coverage = z.infer<typeof coverageSchema>;
export type Viewport = z.infer<typeof viewportSchema>;
export type Rect = z.infer<typeof rectSchema>;
export type ChangeScope = z.infer<typeof changeScopeSchema>;
export type OperationResult<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; details?: unknown } };
