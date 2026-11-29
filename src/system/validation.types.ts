import type { VisualDiff } from '../contracts/visual-replay.js';
export interface VisualEvidenceInput { workingCopyId: string; validationId: string; captures: { captureId: string; artboardId: string; contentRevision: string; renderId: string; visualDiff?: VisualDiff }[] }
