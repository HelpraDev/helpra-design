import { dsThemeIdSchema } from './design-system-themes.js';
import { z } from 'zod';
import { changeScopeSchema, diagnosticSchema, extensionsSchema, hashSchema, idSchema, jsonValueSchema, relativePathSchema, revisionSchema, viewportSchema } from './common.js';
import { componentDirectoryPathSchema, projectComponentDirsSchema } from './project-component-dirs.js';
import { canvasAnnotationsSchema } from './annotations.js';
import { artboardApprovalSchema } from './artboard-approval.js';
import { artboardBackgroundSchema, artboardBorderRadiusSchema, artboardReferenceSchema } from './artboard-appearance.js';
import { MAX_ARTBOARD_TRANSITIONS, screenTransitionSchema } from './screen-transition.js';

const portableRepoSchema = z.string().min(1).max(2048).refine(
  (value) => !/^(?:\/|\\|[A-Za-z]:[\\/]|file:)/i.test(value),
  'Repository reference must be portable and cannot contain a local filesystem path',
);
export const designSystemRefSchema = z.strictObject({
  systemId: idSchema,
  repo: portableRepoSchema.optional(),
});
export const externalDesignSystemPinSchema = z.strictObject({
  systemId: idSchema,
  commitSha: z.string().regex(/^[a-f0-9]{40}$/),
  treeSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export const manifestSchema = z.strictObject({ schemaVersion: z.literal(1), projectId: idSchema, name: z.string().min(1), description: z.string().max(1000).optional(), designSystem: z.literal('design-system/system.json'), designSystemRef: designSystemRefSchema.optional(), components: z.literal('components'), componentDirs: projectComponentDirsSchema.optional(), defaultComponentDir: componentDirectoryPathSchema.optional(), canvases: z.array(relativePathSchema), sourceRoots: z.array(relativePathSchema), assetRoots: z.array(relativePathSchema), extensions: extensionsSchema });
export const designLockSchema = z.strictObject({ schemaVersion: z.literal(1), renderer: z.strictObject({ name: z.literal('helpra-web'), version: z.string().min(1) }), tokenProfile: z.literal('dtcg-2025.10-core-v1'), dependencies: z.record(z.string(), z.string()), designSystem: externalDesignSystemPinSchema.optional(), extensions: extensionsSchema });
export const entryPointSchema = z.strictObject({ kind: z.enum(['html', 'react']), path: relativePathSchema, exportName: z.string().min(1).optional() });
export const canvasSchema = z.strictObject({ schemaVersion: z.literal(1), id: idSchema, name: z.string().min(1), pagePaths: z.array(relativePathSchema), order: z.number().int(), extensions: extensionsSchema });
export const pageSchema = z.strictObject({ schemaVersion: z.literal(1), id: idSchema, canvasId: idSchema, name: z.string().min(1), artboardPaths: z.array(relativePathSchema), order: z.number().int(), route: z.string().optional(), annotations: canvasAnnotationsSchema.optional(), extensions: extensionsSchema });
export const artboardSchema = z.strictObject({ schemaVersion: z.literal(1), id: idSchema, pageId: idSchema, name: z.string().min(1), order: z.number().int(), position: z.strictObject({ x: z.number().finite(), y: z.number().finite() }), viewport: viewportSchema, theme: dsThemeIdSchema, background: artboardBackgroundSchema.optional(), recipeSourceDirectory: z.union([relativePathSchema, z.literal('.')]).optional(), reference: artboardReferenceSchema.optional(), borderRadius: artboardBorderRadiusSchema.optional(), approval: artboardApprovalSchema.optional(), transitions: z.array(screenTransitionSchema).max(MAX_ARTBOARD_TRANSITIONS).optional(), entrypoint: entryPointSchema, scenario: z.strictObject({ id: idSchema, fixturePath: relativePathSchema.optional() }), extensions: extensionsSchema });
export const applyChangesInputSchema = z.strictObject({ workingCopyId: idSchema, operationId: idSchema, expectedRevision: revisionSchema, changes: z.array(z.strictObject({ path: relativePathSchema, expectedHash: hashSchema.nullable(), content: z.string().nullable(), encoding: z.enum(['utf8', 'base64']).optional() })).min(1).max(1000), changeScope: changeScopeSchema, threadRefs: z.array(z.strictObject({ threadId: idSchema, threadVersion: z.number().int().positive() })).optional(), requirements: z.array(z.strictObject({ property: z.string().min(1), value: jsonValueSchema, threadId: idSchema, threadVersion: z.number().int().positive() })).optional() });
export const topologyStepSchema = z.strictObject({
  kind: z.enum(['create', 'rename', 'move', 'reorder', 'duplicate', 'delete', 'compose']),
  entity: z.enum(['canvas', 'page', 'artboard']), id: idSchema.optional(), parentId: idSchema.optional(),
  value: z.object({
    position: artboardSchema.shape.position.optional(), scenario: artboardSchema.shape.scenario.optional(),
    entrypoint: entryPointSchema.optional(), name: artboardSchema.shape.name.optional(), theme: artboardSchema.shape.theme.optional(),
    composition: z.unknown().describe('ScreenRecipe version 1 with a body of component uses and escaped HTML text').optional(),
  }).catchall(z.unknown()).optional(),
});
const topologyMutation = { workingCopyId: idSchema, operationId: idSchema, expectedRevision: revisionSchema };
export const topologyInputSchema = topologyStepSchema.extend(topologyMutation);
const stepRefSchema = z.union([idSchema, z.string().regex(/^\$prev(?:\[\d{1,3}\])?\.id$/)]);
export const batchTopologyInputSchema = z.strictObject({
  ...topologyMutation,
  steps: z.array(topologyStepSchema.extend({
    id: stepRefSchema.optional(), parentId: stepRefSchema.optional(),
    themes: z.array(artboardSchema.shape.theme).min(1).max(3).refine(themes => new Set(themes).size === themes.length, 'Use distinct themes').optional()
      .describe('Create or duplicate an artboard per theme, left to right in one transaction.'),
    gap: z.number().finite().min(0).max(10000).optional(),
  })).min(1).max(100),
});
export const importInputSchema = z.strictObject({
  workingCopyId: idSchema, expectedRevision: revisionSchema, kind: z.enum(['html', 'claude-zip']),
  sourcePath: z.string().min(1).optional(),
  inlineFiles: z.array(z.strictObject({ path: relativePathSchema, content: z.string().min(1).max(11_184_812),
    encoding: z.enum(['utf8', 'base64']).default('utf8') })).min(1).max(400).optional(),
  archiveResourceId: idSchema.optional(), selectedEntrypoints: z.array(relativePathSchema).optional(),
  mode: z.enum(['preview', 'apply']), planId: idSchema.optional(),
  decisions: z.record(z.string(), z.enum(['keep', 'replace', 'rename'])).optional(),
}).refine(input => [input.sourcePath, input.inlineFiles, input.archiveResourceId].filter(Boolean).length === 1
  || input.mode === 'apply' && !input.sourcePath && !input.inlineFiles && !input.archiveResourceId, 'Choose one import source');
const importScreenResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ source: relativePathSchema, status: z.literal('authored'), entrypoint: relativePathSchema, components: z.number().int().positive() }),
  z.strictObject({ source: relativePathSchema, status: z.literal('reference-only') }),
]);
export const importReportSchema = z.strictObject({
  id: idSchema, planId: idSchema,
  provenance: z.strictObject({ kind: z.string(), originalName: z.string(), sha256: hashSchema, importedAt: z.iso.datetime() }),
  transferred: z.array(z.strictObject({ kind: z.string(), path: relativePathSchema, source: relativePathSchema.optional() })),
  unknownFiles: z.array(relativePathSchema), losses: z.array(diagnosticSchema), systemConflicts: z.array(diagnosticSchema), applied: z.boolean(),
  outcome: z.enum(['authored-screens', 'reference-only']).optional(),
  screenResults: z.array(importScreenResultSchema).optional(),
});
