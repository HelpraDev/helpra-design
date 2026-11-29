import { dsThemeIdSchema } from '../contracts/design-system-themes.js';
import { uiStateSchema } from '../contracts/ui-session.js';
import { z } from "zod";
import { artboardEditSchema } from "./projectArtboardEdits.js";
export { initialCamera, type Camera } from "./camera.js";
import {
  artboardSchema,
  canvasSchema,
  designSystemRefSchema,
  manifestSchema,
  pageSchema,
} from "../contracts/project.js";
import {
  coverageSchema,
  diagnosticSchema,
  idSchema,
  rectSchema,
  viewportSchema,
} from "../contracts/common.js";
import { componentSchema, systemSchema } from "../contracts/system.js";
import { threadCoreSchema, anchorSchema } from "../contracts/review.js";
import { publicationMetadataSchema } from "../contracts/publication.schemas.js";
import {
  listRecentsOutputSchema,
  recentItemSchema,
  touchRecentOutputSchema,
  type RecentItem,
} from "../contracts/recents.js";
import {
  setDesignSystemTokensOutputSchema,
  type DesignSystemTokenPatch,
  type SetDesignSystemTokensOutput,
} from "../contracts/design-system-tokens.js";

export {
  listRecentsOutputSchema,
  recentItemSchema,
  setDesignSystemTokensOutputSchema,
  touchRecentOutputSchema,
  type DesignSystemTokenPatch,
  type RecentItem,
  type SetDesignSystemTokensOutput,
};

const publicationField = import.meta.env.HELPRA_PUBLIC_SANDBOX === "true"
  ? z.never().optional()
  : publicationMetadataSchema.optional();

export const projectCanvasSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  pageCount: z.number().int().min(0),
  artboardCount: z.number().int().min(0),
  pendingApprovalCount: z.number().int().min(0),
});
export type ProjectCanvasSummary = z.infer<typeof projectCanvasSummarySchema>;

const workingCopySchema = z.object({
  workingCopyId: z.string(),
  projectId: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  designSystemRef: designSystemRefSchema.optional(),
  componentDirs: z.array(z.string()).optional(),
  pendingApprovalCount: z.number().int().min(0).optional(),
  canvases: z.array(projectCanvasSummarySchema).optional(),
  lastOpenedAt: z.string(),
  publication: publicationField,
  uiState: uiStateSchema.optional(),
});
export const registrySchema = z.object({
  projects: z.array(workingCopySchema),
});
export type WorkingCopy = z.infer<typeof workingCopySchema>;
export const designSystemCatalogItemSchema = z.object({
  systemId: z.string(),
  name: z.string(),
  rootPath: z.string().optional(),
  gitRoot: z.string().optional(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  gitCommit: z.string().optional(),
  lastOpenedAt: z.string(),
  available: z.boolean(),
  error: z.string().optional(),
  connectedProjects: z.array(
    z.object({
      workingCopyId: z.string(),
      projectId: z.string(),
      name: z.string(),
    }),
  ),
});
export const designSystemsListSchema = z.object({
  systems: z.array(designSystemCatalogItemSchema),
});
export type DesignSystemCatalogItem = z.infer<typeof designSystemCatalogItemSchema>;
export const projectSchema = z.object({
  projectId: z.string(),
  workingCopyId: z.string(),
  manifest: manifestSchema,
  contentRevision: z.string(),
  gitCommit: z.string().optional(),
  diagnostics: z.array(diagnosticSchema).default([]),
  publication: publicationField,
});
export type OpenProject = z.infer<typeof projectSchema>;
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
  reviewSequence: z.number().int().nonnegative().optional(),
  publication: publicationField,
  manifest: manifestSchema.optional(),
  topology: topologySchema.optional(),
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
  gitCommit: z.string().optional(),
  theme: dsThemeIdSchema,
  scenario: z.string(),
  viewport: viewportSchema,
  rendererVersion: z.string(),
  dependencyDigest: z.string(),
  emptySketch: z.literal(true).optional(),
  status: z.enum(["ready", "stale", "failed"]),
  previewUrl: z.string().url().optional(),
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
});
export type Comments = z.infer<typeof commentsSchema>;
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
export const mutationSchema = z.object({ contentRevision: z.string() });
export const artboardMutationSchema = artboardEditSchema.partial({ previousRevision: true }).extend({
  artboardId: z.string(),
});
export const projectComponentDirsResultSchema = z.object({
  contentRevision: z.string().optional(),
  componentDirs: z.array(z.string()),
  defaultWriteTarget: z.string().optional(),
});
export const annotationMutationSchema = mutationSchema.extend({
  pageId: idSchema,
  annotationId: idSchema,
});
export const jsonSchema = z.json();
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
