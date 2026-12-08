import { z } from 'zod';
import type { OperationName } from './operations.js';

export const permissionSchema = z.enum([
  'projects.manage', 'canvas.edit', 'comments.read', 'comments.write',
  'drawing.annotate', 'approvals.set_status', 'design_systems.manage',
]);
export type ProjectPermission = z.infer<typeof permissionSchema>;
export const roleIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const projectPermissionsSchema = z.array(permissionSchema).max(permissionSchema.options.length)
  .refine(values => new Set(values).size === values.length, 'Permissions must be unique');

export const standardProjectRoles = {
  designer: { name: 'Дизайнер', permissions: ['canvas.edit', 'comments.read', 'comments.write', 'drawing.annotate', 'approvals.set_status', 'design_systems.manage'] },
  client: { name: 'Заказчик', permissions: ['comments.read', 'comments.write', 'drawing.annotate', 'approvals.set_status'] },
  developer: { name: 'Разработчик', permissions: ['comments.read', 'comments.write'] },
} satisfies Record<string, { name: string; permissions: ProjectPermission[] }>;

export interface ProjectCapabilities {
  projectKey: string;
  workingCopyId: string;
  aclVersion: number;
  role: string;
  permissions: ProjectPermission[];
  operations: OperationName[];
}

export function isScopedPreview(url: string): boolean {
  try { return scopedPreviewMember(new URL(url).pathname) !== undefined; }
  catch { return false; }
}

export function scopedPreviewMember(pathname: string): string | undefined {
  return /^\/p\/[A-Za-z0-9_-]{43}(\/.+)$/.exec(pathname)?.[1];
}
