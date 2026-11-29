import type { z } from 'zod';
import type { ChangeScope, Coverage } from './common.js';
import type { componentSchema, systemSchema, validationReportSchema } from './system.schemas.js';

export type System = z.infer<typeof systemSchema>;
export type Component = z.infer<typeof componentSchema>;
export type ValidationReport = z.infer<typeof validationReportSchema>;

export interface Usage {
  id: string;
  componentId?: string;
  variant?: string;
  tokenPath?: string;
  artboardId: string;
  source: { path: string; exportName?: string; line?: number; hash: string };
  kind: 'react-import' | 'html-module' | 'token-reference' | 'dynamic' | 'detached';
  confidence: 'verified' | 'declared' | 'unknown';
}

export interface UsageQuery {
  workingCopyId: string;
  componentId?: string;
  variant?: string;
  tokenPath?: string;
  cursor?: string;
  limit?: number;
}

export interface ValidateInput {
  workingCopyId: string;
  contentRevision?: string;
  scope?: ChangeScope;
  artboardIds?: string[];
  visual?: boolean;
}

export interface UsageResult {
  usages: Usage[];
  contentRevision: string;
  coverage: Coverage;
  nextCursor?: string;
}
