import { browserUuid } from '../shared/browser-uuid.js';
import type { PreviewEvent } from "../contracts/render.js";
import type { PreviewReadiness } from "./previewProps.js";

type StatusEvent = Extract<PreviewEvent, { type: "preview-loading" | "preview-status" }>;
const SDK_HANDSHAKE_TIMEOUT_MS = 1500;
export const previewNavigationTimeoutMs = 4000;

/** Correlates one preview document's status subscription with its handshake deadline. */
export function createPreviewSdkHandshake() {
  let requestId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function clearDeadline() {
    clearTimeout(timer);
    timer = undefined;
  }

  function reset() {
    clearDeadline();
    requestId = null;
  }

  function query(send: (id: string) => void, report: (readiness: PreviewReadiness) => void,
    onMissing?: () => boolean, timeout = SDK_HANDSHAKE_TIMEOUT_MS) {
    reset();
    const id = browserUuid();
    requestId = id;
    report({ status: "loading" });
    timer = setTimeout(() => {
      if (requestId === id && !onMissing?.()) report({ status: "error", message: "Preview failed to initialize." });
    }, timeout);
    send(id);
  }

  function receive(event: StatusEvent): PreviewReadiness | undefined {
    if (event.payload.requestId !== requestId) return;
    if (event.type === "preview-loading") {
      // The SDK answered. Fullscreen's presentation deadline bounds the remaining wait.
      reset();
      return { status: "loading" };
    }
    clearDeadline();
    // Keep the subscription for failures reported by asynchronous script and load handlers.
    const { error } = event.payload;
    return error === null ? { status: "ready" } : { status: "error", message: error };
  }

  return { query, receive, reset };
}
