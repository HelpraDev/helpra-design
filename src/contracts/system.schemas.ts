import { visualDiffSchema } from './visual-replay.js';
import { z } from 'zod';
import { changeScopeSchema, diagnosticSchema, extensionsSchema, idSchema, jsonValueSchema, relativePathSchema, revisionSchema } from './common.js';
import { dsDocPathSchema, dsImportSpecifierSchema, dsThemesSchema, dsTokenLayersSchema } from './design-system-themes.js';
import { entryPointSchema } from './project.js';
import { RULE_NAMES, VALIDATION_CHECK_NAMES } from './system.constants.js';

import { systemUiLibraryRefSchema } from './system-ui-library.js';

export const ruleSchema = z.strictObject({ path: relativePathSchema, status: z.enum(['draft', 'ready', 'not-applicable']), reason: z.string().min(1).optional() }).superRefine((value, ctx) => { if (value.status === 'not-applicable' && !value.reason) ctx.addIssue({ code: 'custom', path: ['reason'], message: 'A reason is required' }); });
export const systemSchema = z.strictObject({ schemaVersion: z.literal(1), id: idSchema, name: z.string().min(1), tokenProfile: z.literal('dtcg-2025.10-core-v1'), uiLibrary: systemUiLibraryRefSchema.optional(), tokens: dsTokenLayersSchema, themes: dsThemesSchema.optional(), importSpecifier: dsImportSpecifierSchema.optional(), docsOrder: z.array(dsDocPathSchema).max(1000).optional(), requiredRoles: z.array(z.string().min(1)), rules: z.record(z.enum(RULE_NAMES), ruleSchema), extensions: extensionsSchema }).superRefine((system, ctx) => {
  if (system.themes && (system.themes.length !== Object.keys(system.tokens).length - 1 ||
    system.themes.some(theme => !Object.hasOwn(system.tokens, theme.id)))) {
    ctx.addIssue({ code: 'custom', path: ['themes'], message: 'Theme metadata must match the token layers' });
  }
});
export const componentSchema = z.strictObject({ schemaVersion: z.literal(1), id: idSchema, name: z.string().min(1), source: entryPointSchema, variants: z.record(z.string(), z.strictObject({ description: z.string().optional(), props: z.record(z.string(), jsonValueSchema).optional() })), baseComponentIds: z.array(idSchema), examples: z.array(z.strictObject({ id: idSchema, name: z.string().min(1), artboardId: idSchema.optional(), entrypoint: entryPointSchema.optional(), scenario: z.string().optional() })), mappingStatus: z.enum(['mock', 'mapped', 'verified']), readme: relativePathSchema, extensions: extensionsSchema });

export const validationReportSchema = z.strictObject({
  id: idSchema, workingCopyId: idSchema, contentRevision: revisionSchema, createdAt: z.iso.datetime(), scope: changeScopeSchema,
  checks: z.array(z.strictObject({ name: z.enum(VALIDATION_CHECK_NAMES), status: z.enum(['passed', 'failed', 'incomplete', 'not-applicable']), diagnostics: z.array(diagnosticSchema) })).length(VALIDATION_CHECK_NAMES.length),
  usageCoverage: z.strictObject({ found: z.array(z.string()), updated: z.array(z.string()), visualChecked: z.array(z.string()), unknown: z.array(z.string()) }), captureIds: z.array(idSchema), visualDiffs: z.array(visualDiffSchema.extend({ captureId: idSchema, artboardId: idSchema })).optional(), visualCoverage: z.strictObject({requiredCanvasIds:z.array(idSchema),capturedCanvasIds:z.array(idSchema),missingCanvasIds:z.array(idSchema)}).optional(), passed: z.boolean(),
}).superRefine((report, ctx) => {
  if (report.visualCoverage) {
    const coverage = report.visualCoverage;
    for (const ids of Object.values(coverage)) {
      if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'Visual coverage IDs must be unique' });
    }
    const missing = coverage.requiredCanvasIds.filter(id => !coverage.capturedCanvasIds.includes(id));
    if (missing.length !== coverage.missingCanvasIds.length || missing.some(id => !coverage.missingCanvasIds.includes(id))) ctx.addIssue({ code: 'custom', message: 'Missing visual canvases must equal required minus captured canvases' });
  }
  if (new Set(report.checks.map(check => check.name)).size !== VALIDATION_CHECK_NAMES.length) ctx.addIssue({ code: 'custom', message: 'Validation must contain each required check once' });
  const passed = !report.checks.some(check => check.status === 'failed');
  if (report.passed !== passed) ctx.addIssue({ code: 'custom', message: 'passed does not agree with actual checks' });
  for (const check of report.checks) if ((check.status === 'passed' || check.status === 'not-applicable') && check.diagnostics.some(diagnostic => diagnostic.severity === 'error')) ctx.addIssue({ code: 'custom', message: 'A passing check cannot contain errors' });
  if (report.usageCoverage.visualChecked.some(id => !report.usageCoverage.found.includes(id))) ctx.addIssue({ code: 'custom', message: 'Visual usages must belong to found usages' });
  if (report.usageCoverage.visualChecked.length && !report.captureIds.length) ctx.addIssue({ code: 'custom', message: 'Visual usages require capture evidence' });
});
