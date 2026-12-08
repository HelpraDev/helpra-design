import type { ResourceRef } from './render.js';
import { dsImportSpecifierSchema, dsThemeIdSchema } from './design-system-themes.js';
import { projectComponentDirsSchema, sharedPackageDirectorySchema, type ComponentDirectoryEntry } from './project-component-dirs.js';
import { z } from 'zod';
import { designSystemSkillFieldsSchema, type DesignSystemSkillFields, type SystemSkillRead } from './design-system-skill.js';
import { idSchema, relativePathSchema, revisionSchema, viewportSchema } from './common.js';
import { screenCompositionBriefSchema } from './project-brief-screen-pool.js';
import {
  artboardApprovalCountsSchema,
  artboardApprovalSchema,
  artboardApprovalStatusSchema,
} from './artboard-approval.js';

export const PROJECT_BRIEF_MAX_BYTES = 65_536;
export const AUTHORING_BRIEF_MAX_BYTES = 32 * 1024 * 1024;
export const MAX_REFERENCE_IMAGES = 5;
export const projectBriefInputSchema = z.strictObject({
  workingCopyId: idSchema,
  contentRevision: revisionSchema.optional(),
  view: z.enum(['authoring', 'legacy', 'components']).default('authoring'),
  canvasId: idSchema.optional(), pageId: idSchema.optional(),
  maxReferenceImages: z.number().int().min(0).max(MAX_REFERENCE_IMAGES).default(MAX_REFERENCE_IMAGES),
  focus: z.string().trim().min(1).max(200).optional(),
  maxSamples: z.number().int().min(1).max(12).default(6),
  includeTokens: z.boolean().default(true),
  includeComponents: z.boolean().default(true),
});
export type ProjectBriefInput = z.input<typeof projectBriefInputSchema>;
export type ProjectBriefOptions = z.output<typeof projectBriefInputSchema>;

const count = z.number().int().nonnegative();
const label = z.string().max(200);
const labels = z.array(label).max(12);
const theme = dsThemeIdSchema;
const named = z.strictObject({ id: idSchema, name: label, description: label.optional() });
const page = named.extend({ artboardCount: count, themes: z.array(theme), viewports: z.array(viewportSchema) });
export const shellProfileSchema = z.strictObject({
  partial: z.boolean(), hasSidebar: z.boolean(), hasHeader: z.boolean(), hasRightPanel: z.boolean(), hasModal: z.boolean(),
  headings: labels, landmarkTags: labels, topClasses: labels, cssVariablesUsed: labels, componentsUsed: labels,
});
export type ShellProfile = z.infer<typeof shellProfileSchema>;
const sample = z.strictObject({
  artboardId: idSchema, canvasId: idSchema, canvasName: label, pageId: idSchema, pageName: label, name: label,
 viewport: viewportSchema, theme, entrypoint: z.strictObject({ kind: z.enum(['html', 'react']), path: relativePathSchema }),
 compositionPath: relativePathSchema.optional(),
  approvalStatus: artboardApprovalStatusSchema.optional(),
  approval: artboardApprovalSchema.optional(),
  shellProfile: shellProfileSchema, nextSteps: z.tuple([z.literal('design_get_context'), z.literal('design_screenshot_artboard')]),
});
const referenceScreen = sample.omit({ nextSteps: true, approval: true, approvalStatus: true, compositionPath: true }).extend({
  referenceNote: z.string().max(280).optional(), previewResourceUri: z.string().optional(), codeExcerpt: z.string().max(8192),
});
const projectComponentDir = z.union([sharedPackageDirectorySchema, z.strictObject({
  dirId: idSchema, label: z.string(), kind: z.literal('project_relative'), relativePath: relativePathSchema,
  importPrefix: z.string(), virtualWritePrefix: z.string(), isDefaultWriteTarget: z.boolean(),
  componentCount: count, partial: z.boolean().optional(),
  components: z.array(z.strictObject({ name: z.string(), exports: z.array(z.string()), virtualPath: z.string(), importSpecifier: z.string() })),
})]);
export const tokenCategories = ['surface', 'text', 'border', 'accent', 'radius', 'shadow', 'spacing', 'typography'] as const;
const tokenValue = z.string().max(512).nullable();
const token = z.strictObject({
  cssName: label, valuesByTheme: z.record(theme, tokenValue),
});
const component = z.strictObject({
  id: idSchema, name: label, exportName: label, importSpecifier: dsImportSpecifierSchema, variants: labels,
  mappingStatus: z.enum(['mock', 'mapped', 'verified']), usageCount: count,
  example: z.strictObject({ artboardId: idSchema.optional(), path: relativePathSchema.optional() }).optional(),
});
const warnings = z.array(z.string().min(1).max(200).regex(/^[^/\\]+$/u)).max(12);
export const projectBriefOutputSchema = z.strictObject({
  project: z.strictObject({
    projectId: idSchema, workingCopyId: idSchema, name: label, contentRevision: revisionSchema,
    canvasCount: count, pageCount: count, artboardCount: count, themes: z.array(theme), componentCount: count,
    approvalCounts: artboardApprovalCountsSchema.optional(),
  }),
  trajectory: z.array(named.extend({ pages: z.array(page) })), sampleScreens: z.array(sample).max(12),
  referenceScreens: z.array(referenceScreen).max(8), componentDirs: projectComponentDirsSchema,
  projectComponentDirs: z.array(projectComponentDir), defaultWriteTarget: z.string(),
 screenComposition: screenCompositionBriefSchema,
  designSystem: z.strictObject({
    ...designSystemSkillFieldsSchema.shape,
    tokens: z.partialRecord(z.enum(tokenCategories), z.array(token).max(12)).optional(),
    components: z.array(component).max(64).optional(), usageScope: z.literal('sampled-entrypoints').optional(),
    documents: z.array(z.strictObject({ title: label, path: relativePathSchema })).max(64),
  }),
  guardrails: z.array(z.string().max(300)), coverage: z.strictObject({ known: count, unknown: count, complete: z.boolean() }), warnings,
});
export type ProjectBrief = z.infer<typeof projectBriefOutputSchema>;
export type BriefSystem = ProjectBrief['designSystem'];

export interface AuthoringProjectBrief {
  view: 'authoring';
  project: { projectId: string; workingCopyId: string; name: string; contentRevision: string };
  designSystem: DesignSystemSkillFields & { id: string; name: string; themes: string[]; tokenFiles: string[];
    tokens?: { path: string; content: string }[]; cssByTheme?: Record<string, string>;
    documents: { path: string; content: string }[]; additionalDocs: string[] };
  components: { designSystem: { name: string; path: string; variants: string[]; props: string[] }[];
    project: { name: string; path: string; exports: string[]; props: string[] }[] };
  componentDirs?: ComponentDirectoryEntry[];
  projectComponentDirs?: import('../project/project-component-dirs.js').ProjectComponentDirs['projectComponentDirs'];
  referenceScreens: { artboardId: string; name: string; theme: string; canvasId: string; pageId: string;
    width: number; height: number; captureId: string; resource: ResourceRef }[];
  remainingReferenceIds: string[];
}

export interface ComponentProjectBrief {
  view: 'components';
  project: { projectId: string; workingCopyId: string; name: string; contentRevision: string };
  skillRead: SystemSkillRead;
  componentDirs: ComponentDirectoryEntry[];
  projectComponentDirs: import('../project/project-component-dirs.js').ProjectComponentDirs['projectComponentDirs'];
  defaultWriteTarget: string;
  warnings?: string[];
}
