import type { ChangeScope, JsonValue } from '../contracts/common.js';
import type { ApplyChangesInput } from '../contracts/project.js';

export interface ContextInput { workingCopyId: string; include?: string[]; ruleNames?: string[]; contentRevision?: string }
export interface InspectInput { workingCopyId: string; artboardId: string; nodeId?: string; instanceId?: string; componentId?: string; contentRevision?: string }
export interface PreflightInput { workingCopyId: string; expectedRevision: string; changeScope: ChangeScope; requirements: { threadId: string; threadVersion: number; property: string; value: JsonValue }[]; threadRefs: { threadId: string; threadVersion: number }[]; changes?: ApplyChangesInput['changes'] }
