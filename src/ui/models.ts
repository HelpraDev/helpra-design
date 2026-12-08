import { dsThemeIdSchema } from '../contracts/design-system-themes.js';
import { workflowVersionSchema } from '../contracts/workflow.js';
import { z } from "zod";
import { artboardEditSchema } from "./projectArtboardEdits.js";
export { initialCamera, type Camera } from "./camera.js";
import {
  artboardSchema,
  canvasSchema,
  manifestSchema,
  pageSchema,
} from "../contracts/project.js";
import {
  coverageSchema,
  diagnosticSchema,
  hashSchema,
  idSchema,
  rectSchema,
  relativePathSchema,
  viewportSchema,
} from "../contracts/common.js";
import { componentSchema, systemSchema } from "../contracts/system.js";
import { threadCoreSchema, anchorSchema } from "../contracts/review.js";
import {
  setDesignSystemTokensOutputSchema,
  type DesignSystemTokenPatch,
  type SetDesignSystemTokensOutput,
} from "../contracts/design-system-tokens.js";
import {
  designSystemCatalogItemSchema,
  designSystemsListSchema,
  jsonSchema,
  listRecentsOutputSchema,
  mutationSchema,
  projectCanvasSummarySchema,
  projectComponentDirsResultSchema,
  projectSchema,
  publicationField,
  recentItemSchema,
  registrySchema,
  summaryContextSchema,
  touchRecentOutputSchema,
  workingCopySchema,
  type DesignSystemCatalogItem,
  type OpenProject,
  type ProjectCanvasSummary,
  type RecentItem,
  type WorkingCopy,
} from "./homeModels.js";

export {
  designSystemCatalogItemSchema,
  designSystemsListSchema,
  jsonSchema,
  listRecentsOutputSchema,
  mutationSchema,
  projectCanvasSummarySchema,
  projectComponentDirsResultSchema,
  projectSchema,
  recentItemSchema,
  registrySchema,
  setDesignSystemTokensOutputSchema,
  summaryContextSchema,
  touchRecentOutputSchema,
  workingCopySchema,
  type DesignSystemCatalogItem,
  type DesignSystemTokenPatch,
  type OpenProject,
  type ProjectCanvasSummary,
  type RecentItem,
  type SetDesignSystemTokensOutput,
  type WorkingCopy,
};

const located = <T extends z.ZodType>(schema: T) =>
  z.object({ path: z.string(), value: schema });
export const topologySchema = z.object({
  canvases: z.array(located(canvasSchema)),
  pages: z.array(located(pageSchema)),
  artboards: z.array(located(artboardSchema)),
  emptySketchIds: z.array(idSchema).optional(),
});
export type Topology = z.infer<typeof topologySchema>;
export const contextSchema = z.object({
  projectId: z.string(),
  workingCopyId: z.string(),
  contentRevision: z.string(),
  visibilityVersion: workflowVersionSchema.optional(),
  reviewSequence: z.number().int().nonnegative().optional(),
  publication: publicationField,
  manifest: manifestSchema.optional(),
  topology: topologySchema.optional(),
  topologyIncomplete: z.literal(true).optional(),
  sketchArtboards: z.array(z.object({ artboardId: idSchema, isEmptySketch: z.literal(true) })).optional(),
  navigationSelection: z.object({ artboardId: idSchema, pageId: idSchema, canvasId: idSchema }).optional(),
  components: z.array(componentSchema).optional(),
  files: z
    .array(
      z.object({
        path: z.string(),
        content: z.string().optional(),
        hash: z.string().optional(),
        size: z.number().optional(),
      }),
    )
    .optional(),
  coverage: coverageSchema.optional(),
  warnings: z.array(diagnosticSchema).optional(),
  nextCursor: z.string().optional(),
});
const tokenItemSchema = z.object({
  path: z.string(),
  type: z.string(),
  value: z.unknown(),
  cssName: z.string(),
  cssValue: z.string(),
  source: z.string(),
  alias: z.string().optional(),
  description: z.string().optional(),
});
const tokenThemeSchema = z.object({
  theme: dsThemeIdSchema,
  catalog: z.array(tokenItemSchema),
  css: z.string(),
  diagnostics: z.array(diagnosticSchema),
  passed: z.boolean(),
});
export const systemResultSchema = z.object({
  system: systemSchema,
  components: z.array(componentSchema),
  rules: z.object({
    profile: z.string(),
    complete: z.boolean(),
    ready: z.number(),
    total: z.number(),
    sections: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        status: z.enum(["draft", "ready", "not-applicable"]),
        structuralReady: z.boolean(),
        diagnostics: z.array(diagnosticSchema),
      }),
    ),
    diagnostics: z.array(diagnosticSchema),
    substantiveReview: z.literal("not-performed"),
  }),
  tokenBuild: z.object({
    byTheme: z.record(dsThemeIdSchema, tokenThemeSchema),
    passed: z.boolean(),
  }).or(z.object({ light: tokenThemeSchema, dark: tokenThemeSchema, passed: z.boolean() })
    .transform(({ light, dark, passed }) => ({ byTheme: { light, dark }, passed }))),
  contentRevision: z.string(),
  warnings: z.array(diagnosticSchema).default([]),
  coverage: coverageSchema.optional(),
});
export type SystemResult = z.infer<typeof systemResultSchema>;
export const sourceSchema = z.object({
  path: z.string(),
  exportName: z.string().optional(),
  hash: z.string(),
  line: z.number().optional(),
});
export const usageSchema = z.object({
  id: z.string(),
  componentId: z.string().optional(),
  variant: z.string().optional(),
  tokenPath: z.string().optional(),
  artboardId: z.string(),
  source: sourceSchema,
  kind: z.enum([
    "react-import",
    "html-module",
    "token-reference",
    "dynamic",
    "detached",
  ]),
  confidence: z.enum(["verified", "declared", "unknown"]),
});
export const usagesSchema = z.object({
  usages: z.array(usageSchema),
  contentRevision: z.string(),
  coverage: coverageSchema,
  nextCursor: z.string().optional(),
});
export type Usages = z.infer<typeof usagesSchema>;
export const renderSchema = z.object({
  renderId: z.string(),
  projectId: z.string(),
  workingCopyId: z.string(),
  artboardId: z.string(),
  contentRevision: z.string(),
  requestedRevision: z.string().optional(),
  visibilityVersion: workflowVersionSchema.optional(),
  gitCommit: z.string().optional(),
  theme: dsThemeIdSchema,
  scenario: z.string(),
  viewport: viewportSchema,
  rendererVersion: z.string(),
  dependencyDigest: z.string(),
  dependencyPaths: z.array(relativePathSchema).optional(),
  emptySketch: z.literal(true).optional(),
  status: z.enum(["ready", "stale", "failed"]),
  previewUrl: z.string().url().optional(),
  previewExpiresAt: z.iso.datetime().optional(),
  displayLeaseKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
  channelId: z.string(),
  previousRenderId: z.string().optional(),
  diagnostics: z.array(diagnosticSchema),
  createdAt: z.string(),
});
export const resourceSchema = z.object({ id: z.string(), url: z.string() });
export const captureSchema = z.object({
  id: z.string(),
  mimeType: z.literal("image/png"),
  width: z.number(),
  height: z.number(),
  contentRevision: z.string(),
  renderId: z.string(),
  artboardId: z.string(),
  theme: dsThemeIdSchema,
  scenario: z.string(),
  viewport: viewportSchema,
  rect: rectSchema.optional(),
  scale: z.number(),
  mode: z.enum(["scenario-replay", "managed-tab-exact"]),
  reproducible: z.boolean(),
  warnings: z.array(diagnosticSchema),
  resource: resourceSchema,
  sha256: z.string(),
});
export const threadSchema = threadCoreSchema.extend({
  originalCapture: captureSchema.optional(),
});
export const commentsSchema = z.object({
  projectId: z.string(),
  workingCopyId: z.string(),
  contentRevision: z.string(),
  threads: z.array(
    z.object({
      thread: threadSchema,
      anchorStatus: z.object({
        status: z.enum(["exact", "candidate", "missing", "ambiguous"]),
        anchor: anchorSchema,
        renderId: z.string().optional(),
        rect: rectSchema.optional(),
        reason: z.string().optional(),
      }),
    }),
  ),
  coverage: coverageSchema,
  warnings: z.array(diagnosticSchema),
  nextCursor: z.string().optional(),
  resolvedCount: z.number().int().nonnegative().optional(),
  resolvedMembershipHash: hashSchema.optional(),
  groupMembershipHash: hashSchema.optional(),
});
type CommentResponse = z.infer<typeof commentsSchema>;
export type Comments = Omit<CommentResponse, "threads"> & {
  threads: (CommentResponse["threads"][number] & { anchorPending?: boolean; anchorOptimistic?: boolean; anchorReadSeq?: number })[];
};
export const exportResultSchema = z.object({
  id: z.string(),
  format: z.enum(["png", "pdf", "html", "source"]),
  contentRevision: z.string(),
  files: z.array(
    z.object({
      name: z.string(),
      mimeType: z.string(),
      resource: resourceSchema,
      sha256: z.string(),
      artboardId: z.string().optional(),
    }),
  ),
  mapping: z.array(
    z.object({
      file: z.string(),
      artboardId: z.string(),
      renderId: z.string(),
    }),
  ),
  warnings: z.array(diagnosticSchema),
});
export const artboardMutationSchema = artboardEditSchema.partial({ previousRevision: true }).extend({
  artboardId: z.string(),
});
export const annotationMutationSchema = mutationSchema.extend({
  pageId: idSchema,
  annotationId: idSchema,
});
export type Panel = "inspect" | "comments";
export function shortRevision(revision: string): string {
  return revision.replace(/^sha256:/, "").slice(0, 8);
}

export const inspectionSchema = z.object({
  mappingStatus: z.enum(["exact", "ambiguous", "nearest-component", "missing"]),
  componentMapping: z.enum(["verified", "declared", "unknown"]).optional(),
  confirmedAncestorNodeId: z.string().optional(),
  definition: componentSchema.nullish(),
  component: componentSchema.nullish(),
  usage: usageSchema.optional(),
  usages: z.array(usageSchema).optional(),
  source: sourceSchema.partial({ hash: true }).nullish(),
  mappingRevision: z.string().optional(),
  warnings: z.array(z.object({ message: z.string() })).default([]),
});
export type Inspection = z.infer<typeof inspectionSchema>;
