import { z } from 'zod';
import { revisionSchema, hashSchema, viewportSchema } from '../../src/contracts/common.js';

export const contextSchema = z.object({ projectId: z.string(), workingCopyId: z.string(), contentRevision: revisionSchema }).passthrough();
export const renderSchema = z.object({ renderId: z.string(), contentRevision: revisionSchema, artboardId: z.string(), theme: z.string(), scenario: z.string(), viewport: viewportSchema, status: z.enum(['ready', 'stale', 'failed']), previewUrl: z.string().optional(), channelId: z.string(), diagnostics: z.array(z.object({ code: z.string() }).passthrough()) }).passthrough();
export const captureSchema = z.object({ id: z.string(), mimeType: z.literal('image/png'), width: z.number().positive(), height: z.number().positive(), contentRevision: revisionSchema, renderId: z.string(), artboardId: z.string(), theme: z.string(), scenario: z.string(), scale: z.number(), mode: z.enum(['scenario-replay', 'managed-tab-exact']), resource: z.object({ id: z.string(), url: z.string() }), sha256: hashSchema }).passthrough();
export const exportSchema = z.object({ id: z.string(), format: z.enum(['png', 'pdf', 'html', 'source']), contentRevision: revisionSchema, files: z.array(z.object({ name: z.string(), mimeType: z.string(), resource: z.object({ id: z.string(), url: z.string() }), sha256: hashSchema, artboardId: z.string().optional() })), mapping: z.array(z.object({ file: z.string(), artboardId: z.string(), renderId: z.string() })), warnings: z.array(z.object({ code: z.string(), message: z.string() }).passthrough()) }).passthrough();
export const applySchema = z.object({ previousRevision: revisionSchema, contentRevision: revisionSchema, changedPaths: z.array(z.string()), beforeSnapshot: z.string(), afterSnapshot: z.string() }).passthrough();
export const validationSchema = z.object({ id: z.string(), contentRevision: revisionSchema, passed: z.boolean(), checks: z.array(z.object({ name: z.string(), status: z.string(), diagnostics: z.array(z.object({ code: z.string(), message: z.string(), severity: z.string() }).passthrough()) }).passthrough()), usageCoverage: z.object({ found: z.array(z.string()), updated: z.array(z.string()), visualChecked: z.array(z.string()), unknown: z.array(z.string()) }), captureIds: z.array(z.string()) }).passthrough();

export function validationLimitations(report: z.infer<typeof validationSchema>): string[] {
  const limitations = report.checks.filter((check) => check.status === 'incomplete').map((check) => `${check.name}: ${check.diagnostics.map((diagnostic) => diagnostic.message).join('; ')}`);
  if (report.usageCoverage.unknown.length) limitations.push(`Static index reports ${report.usageCoverage.unknown.length} unknown usages; no complete usage coverage claimed.`);
  return limitations;
}
