import { z } from 'zod';
import type { JsonValue } from './common.types.js';

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema),
]));
export const idSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
export const relativePathSchema = z.string().min(1).max(1024).refine((value) => {
  let decoded = value;
  try { for (let i = 0; i < value.length; i++) {const next=decodeURIComponent(decoded);if(next===decoded)break;decoded=next;} } catch { return false; }
  return !decoded.includes('\\') && !Array.from(decoded).some(character => character.charCodeAt(0) < 0x20) && !decoded.startsWith('/') && !/^[A-Za-z]:/.test(decoded)
    && decoded.split('/').every((part) => part && !/[. ]$|[<>:"|?*]/.test(part) && !windowsDevice.test(part));
}, 'Expected a POSIX project-relative path without traversal');
export const revisionSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const hashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const diagnosticSchema = z.strictObject({
  code: z.string(), message: z.string(), severity: z.enum(['error', 'warning']),
  path: z.string().optional(), pointer: z.string().optional(), targetId: z.string().optional(),
});
export const coverageSchema = z.strictObject({ complete: z.boolean(), known: z.number().int().nonnegative(), unknown: z.number().int().nonnegative(), warnings: z.array(diagnosticSchema) });
export const viewportSchema = z.strictObject({ width: z.number().int().min(1).max(16384), height: z.number().int().min(1).max(32768) });
export const rectSchema = z.strictObject({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive().finite(), height: z.number().positive().finite() });
export const changeScopeSchema = z.strictObject({
  kind: z.enum(['component', 'variant', 'token', 'artboard', 'project']), componentId: idSchema.optional(),
  variant: z.string().optional(), tokenPath: z.string().optional(), artboardId: idSchema.optional(), property: z.string().optional(),
}).superRefine((value, ctx) => {
  const required = value.kind === 'component' || value.kind === 'variant' ? 'componentId' : value.kind === 'token' ? 'tokenPath' : value.kind === 'artboard' ? 'artboardId' : undefined;
  if (required && !value[required]) ctx.addIssue({ code: 'custom', path: [required], message: `Required for ${value.kind} scope` });
  if (value.kind === 'variant' && !value.variant) ctx.addIssue({ code: 'custom', path: ['variant'], message: 'Variant is required' });
});
export const extensionsSchema = z.record(z.string(), jsonValueSchema).optional();
