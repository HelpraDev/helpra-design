import { z } from 'zod';
import { relativePathSchema } from './common.js';

export const dsThemeIdSchema = z.string().max(120)
  .regex(/^[a-zA-Z0-9]+(?:[-_][a-zA-Z0-9]+)*$/)
  .refine(id => !['foundation', 'constructor', 'prototype', '__proto__'].includes(id.toLowerCase()),
    'Reserved design-system theme ID');

export const dsImportSpecifierSchema = z.string().max(200).regex(
  /^(?:@[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_.-]*(?:\/[a-z0-9][a-z0-9_.-]*)*$/,
);

export const dsThemeSchema = z.strictObject({
  id: dsThemeIdSchema,
  label: z.string().trim().min(1).max(120),
  colorScheme: z.enum(['light', 'dark']),
  isDefault: z.boolean().optional(),
});
export const dsThemesSchema = z.array(dsThemeSchema).min(2).max(64).superRefine((themes, ctx) => {
  if (new Set(themes.map(theme => theme.id.toLowerCase())).size !== themes.length ||
      themes.filter(theme => theme.isDefault).length > 1) {
    ctx.addIssue({ code: 'custom', message: 'Theme IDs must be unique and at most one theme can be the default' });
  }
});
export const dsDocPathSchema = relativePathSchema.pipe(z.string().regex(
  /^(?:(?:rules|docs)\/)?[\p{L}\p{N}][\p{L}\p{N}_.-]*\.md$/iu, 'Expected a Markdown file in the system root, rules/ or docs/',
));

export const dsTokenLayersSchema = z.object({ foundation: relativePathSchema }).catchall(relativePathSchema)
  .superRefine((layers, ctx) => {
    const themes = Object.keys(layers).filter(id => id !== 'foundation');
    if (themes.length < 2 || themes.length > 64 || themes.some(id => !dsThemeIdSchema.safeParse(id).success) ||
        new Set(themes.map(id => id.toLowerCase())).size !== themes.length) {
      ctx.addIssue({ code: 'custom', message: 'Expected two or more distinct theme layers' });
    }
  });
