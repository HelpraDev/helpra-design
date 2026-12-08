/** A fresh URL only earns another retry after its SDK confirms the document opened. */
export function createPreviewNavigationRetry() {
  let url: string | undefined;
  let opened = false;
  let retried = false;
  return {
    navigate(next: string) {
      if (next === url) return;
      url = next;
      opened = false;
    },
    confirmOpen(documentUrl: string | undefined) {
      if (!url || documentUrl !== url || opened) return;
      opened = true;
      retried = false;
    },
    retry() {
      if (!url || retried) return false;
      retried = true;
      return true;
    },
  };
}
