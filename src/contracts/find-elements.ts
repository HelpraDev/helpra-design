import { z } from 'zod';
import { coverageSchema, hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';

// Applies to the transport result, including the HTTP or MCP envelope.
export const FIND_ELEMENTS_RESPONSE_MAX_BYTES = 64 * 1024;
const pageSize = 100;
const cursor = z.string().min(1).max(4096);
// Compound HTML selectors separated by commas outside attribute values.
const identifier = '[A-Za-z_][A-Za-z0-9_-]*';
const lineSeparators = '\u2028\u2029';
const attributeValue = String.raw`(?:${identifier}|"[^"\\\r\n\f${lineSeparators}]*"|'[^'\\\r\n\f${lineSeparators}]*')`;
const attribute = String.raw`\[${identifier}(?:=${attributeValue})?\]`;
const predicate = String.raw`(?:\.${identifier}|#${identifier}|${attribute})`;
const compound = String.raw`(?:[A-Za-z][A-Za-z0-9-]*${predicate}*|${predicate}+)`;
// MCP clients may compile this pattern with RE2. Keep ECMAScript whitespace explicit.
const whitespace = '[\\t-\\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]';
const selectorPattern = `^${compound}(?:${whitespace}*,${whitespace}*${compound})*$`;
// RegExp.source escapes Unicode line separators again. Publish the original string.
export const compoundSelectorSchema = z.string().trim().min(1).max(512)
  .regex(new RegExp(selectorPattern))
  .meta({ pattern: selectorPattern });
export const findElementsDiagnosticSchema = z.strictObject({
  code: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/),
  severity: z.enum(['warning', 'error']),
  message: z.string().min(1).max(512).regex(/^[^/\\]+$/u, 'Use the path field for file locations'),
  path: relativePathSchema.optional(),
});
const warnings = z.array(findElementsDiagnosticSchema).max(20);

export const findElementsInputSchema = z.strictObject({
  workingCopyId: idSchema,
  contentRevision: revisionSchema.optional(),
  selector: compoundSelectorSchema.optional(),
  text: z.string().trim().min(1).max(500).optional(),
  structuralHash: hashSchema.optional(),
  scope: z.strictObject({
    canvasId: idSchema.optional(),
    pageId: idSchema.optional(),
    artboardId: idSchema.optional(),
  }).optional(),
  limit: z.number().int().min(1).max(pageSize).optional(),
  cursor: cursor.optional(),
});
export type FindElementsInput = z.infer<typeof findElementsInputSchema>;

export const findElementsMatchSchema = z.strictObject({
  artboardId: idSchema,
  pageId: idSchema,
  canvasId: idSchema,
  sourcePath: relativePathSchema,
  fileHash: hashSchema,
  textSnippet: z.string().max(240),
  structuralHash: hashSchema,
  clusterId: hashSchema,
  clusterCount: z.number().int().positive(),
  selectorHint: z.string().min(1).max(512),
});
export type FindElementsMatch = z.infer<typeof findElementsMatchSchema>;

export const findElementsOutputSchema = z.strictObject({
  workingCopyId: idSchema,
  contentRevision: revisionSchema,
  matches: z.array(findElementsMatchSchema).max(pageSize),
  total: z.number().int().nonnegative(),
  nextCursor: cursor.optional(),
  coverage: coverageSchema.extend({ warnings }),
  warnings,
});
export type FindElementsOutput = z.infer<typeof findElementsOutputSchema>;
