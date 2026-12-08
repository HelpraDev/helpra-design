import type * as EditorRoutes from '../ui/agentDeliveryRoutes.js';

function unavailable(): never {
  throw new Error('Agent delivery is unavailable in the public sandbox');
}

export const agentTargetsPath: typeof EditorRoutes.agentTargetsPath = unavailable;
export const approvalCommentPath: typeof EditorRoutes.approvalCommentPath = unavailable;
export const isScopedAgentTargetsPath: typeof EditorRoutes.isScopedAgentTargetsPath = () => false;
