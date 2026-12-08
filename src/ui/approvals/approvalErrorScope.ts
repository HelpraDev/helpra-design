export function createApprovalErrorScope() {
  let current: { artboardId: string } | undefined;
  return {
    begin(artboardId: string) {
      current = { artboardId };
      return current;
    },
    clear() {
      current = undefined;
    },
    accepts(attempt: { artboardId: string }) {
      return current === attempt;
    },
  };
}
