const copyRoute = (id: string): string => '/api/working-copies/' + encodeURIComponent(id);

export function agentTargetsPath(workingCopyId?: string): string {
  return (workingCopyId ? copyRoute(workingCopyId) : '/api') + '/agent-targets';
}

export function isScopedAgentTargetsPath(pathname: string): boolean {
  return /^\/api\/working-copies\/[^/]+\/agent-targets$/u.test(pathname);
}

export function approvalCommentPath(workingCopyId: string, artboardId: string): string {
  return copyRoute(workingCopyId) + '/artboards/' + encodeURIComponent(artboardId) + '/approval-comment';
}
