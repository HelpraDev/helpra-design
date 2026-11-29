import { z } from 'zod';
import { DesignError, hashSchema, idSchema, relativePathSchema, revisionSchema } from './common.js';

import { dsThemeIdSchema } from './design-system-themes.js';
export { dsThemeIdSchema } from './design-system-themes.js';

const FORBIDDEN_FONT_CSS_PATTERN = /[;{}\r\n\\<>()@:]|\/\*|\*\//;
const SAFE_FONT_FAMILY_NAME = /^[A-Za-z0-9\u00C0-\u024F\u0400-\u04FF _.-]+$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function parseCssFontFamilyStack(stack: string): string[] {
  if (hasControlChar(stack) || FORBIDDEN_FONT_CSS_PATTERN.test(stack)) {
    throw new DesignError('invalid_input', 'Font-family stack contains disallowed CSS characters');
  }
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of stack) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new DesignError('invalid_input', 'Unclosed quote in font-family stack');
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  if (parts.length === 0 || parts.length > 20) {
    throw new DesignError('invalid_input', 'Font-family stack must contain between 1 and 20 families');
  }
  for (const family of parts) {
    if (family.length > 100 || !SAFE_FONT_FAMILY_NAME.test(family)) {
      throw new DesignError('invalid_input', `Invalid font family name: ${family}`);
    }
  }
  return parts;
}

export function formatCssFontFamilyStack(families: readonly string[]): string {
  return families
    .map((family) => (family.includes(' ') ? `"${family}"` : family))
    .join(', ');
}

export const dsFontFamilyStackSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .superRefine((value, ctx) => {
    try {
      parseCssFontFamilyStack(value);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid font-family stack',
      });
    }
  });

export const dsTokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Token name must be kebab-case')
  .refine(name => !['constructor', 'prototype'].includes(name), 'Reserved token name');

export const dsHexColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/, 'Expected #RRGGBB or #RRGGBBAA hex color');

const tokenPath = z.string().max(240).regex(/^(?:foundation|semantic)(?:\.[a-zA-Z0-9_-]+)+$/);
const px = z.number().finite().min(-2000).max(2000);
const shadowLayer = z.strictObject({
  x: px, y: px, blur: z.number().finite().min(0).max(2000), spread: px,
  color: dsHexColorSchema, inset: z.boolean().optional(),
});

export const designSystemTokenPatchSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('color'),
    name: dsTokenNameSchema,
    theme: dsThemeIdSchema,
    value: dsHexColorSchema,
  }),
  z.strictObject({
    kind: z.literal('fontFamily'),
    name: dsTokenNameSchema,
    value: dsFontFamilyStackSchema,
  }),
  z.strictObject({
    kind: z.literal('spacing'),
    name: dsTokenNameSchema,
    value: z.number().finite().min(0).max(2000),
  }),
  z.strictObject({
    kind: z.literal('radius'),
    name: dsTokenNameSchema,
    value: z.number().finite().min(0).max(9999),
  }),
  z.strictObject({
    kind: z.literal('fontSize'),
    name: dsTokenNameSchema,
    value: z.number().finite().min(1).max(400),
  }),
  z.strictObject({
    kind: z.literal('fontWeight'),
    name: dsTokenNameSchema,
    value: z.number().int().min(1).max(1000),
  }),
  z.strictObject({
    kind: z.literal('lineHeight'),
    name: dsTokenNameSchema,
    value: z.number().finite().min(0.1).max(10),
  }),
  z.strictObject({
    kind: z.literal('transition'),
    name: dsTokenNameSchema,
    value: z.number().finite().min(0).max(60000),
  }),
  z.strictObject({ kind: z.literal('shadow'), name: dsTokenNameSchema, value: z.array(shadowLayer).min(1).max(8) }),
  z.strictObject({ kind: z.literal('semanticRole'), theme: dsThemeIdSchema, role: tokenPath,
    value: z.union([dsHexColorSchema, tokenPath]) }),
  z.strictObject({ kind: z.literal('letterSpacing'), name: dsTokenNameSchema, value: px }),
  z.strictObject({ kind: z.literal('opacity'), name: dsTokenNameSchema, value: z.number().min(0).max(1) }),
  z.strictObject({ kind: z.literal('borderWidth'), name: dsTokenNameSchema, value: z.number().min(0).max(2000) }),
  z.strictObject({ kind: z.literal('zIndex'), name: dsTokenNameSchema, value: z.number().int().min(-100000).max(100000) }),
  z.strictObject({ kind: z.literal('renameToken'), path: tokenPath, newName: dsTokenNameSchema }),
  z.strictObject({ kind: z.literal('deleteToken'), path: tokenPath }),

]);

export const setDesignSystemTokensInputSchema = z.strictObject({
  systemId: idSchema,
  expectedRevision: revisionSchema,
  patches: z.array(designSystemTokenPatchSchema).min(1).max(100),
});

export const setDesignSystemTokensOutputSchema = z.strictObject({
  systemId: idSchema,
  previousRevision: revisionSchema,
  contentRevision: revisionSchema,
  systemDigest: hashSchema,
  changedPaths: z.array(relativePathSchema),
});

export type DesignSystemTokenPatch = z.infer<typeof designSystemTokenPatchSchema>;
export type SetDesignSystemTokensInput = z.infer<typeof setDesignSystemTokensInputSchema>;
export type SetDesignSystemTokensOutput = z.infer<typeof setDesignSystemTokensOutputSchema>;
