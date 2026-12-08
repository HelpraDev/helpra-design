import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { PreviewEvent } from "../../src/contracts/render.js";
import { createPreviewSdkHandshake, previewNavigationTimeoutMs } from "../../src/ui/previewSdkHandshake.js";

const envelope = { protocol: "helpra-design-preview", version: 1, channelId: "channel", renderId: "render" } as const;
type StatusError = Extract<PreviewEvent, { type: "preview-status" }>["payload"]["error"];

function setup() {
  const handshake = createPreviewSdkHandshake();
  const report = vi.fn();
  const query = () => {
    const send = vi.fn<(id: string) => void>();
    handshake.query(send, report);
    expect(send).toHaveBeenCalledOnce();
    const [requestId] = send.mock.calls[0]!;
    return requestId;
  };
  const status = (requestId: string, error: StatusError = null) =>
    handshake.receive({ ...envelope, type: "preview-status", payload: { requestId, error } });
  const loading = (requestId: string) =>
    handshake.receive({ ...envelope, type: "preview-loading", payload: { requestId } });
  return { handshake, report, query, status, loading };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test("an unanswered status query fails after 1.5 seconds", () => {
  const { query, report } = setup();
  query();
  vi.advanceTimersByTime(1499);
  expect(report.mock.calls).toEqual([[{ status: "loading" }]]);
  vi.advanceTimersByTime(1);
  expect(report).toHaveBeenLastCalledWith({ status: "error", message: "Preview failed to initialize." });
});

test("an unanswered navigation asks for recovery before surfacing a readiness error", () => {
  const { handshake, report } = setup();
  const recover = vi.fn(() => true);
  handshake.query(vi.fn(), report, recover, previewNavigationTimeoutMs);
  vi.advanceTimersByTime(previewNavigationTimeoutMs - 1);
  expect(recover).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(recover).toHaveBeenCalledOnce();
  expect(report.mock.calls).toEqual([[{ status: "loading" }]]);
});

test("a matching loading reply cancels the handshake deadline while the document prepares", () => {
  const { query, report, loading, status } = setup();
  const requestId = query();
  expect(loading(requestId)).toEqual({ status: "loading" });
  vi.advanceTimersByTime(1500);
  expect(report.mock.calls).toEqual([[{ status: "loading" }]]);
  expect(status(requestId)).toBeUndefined();
});

test("new queries reject stale replies and accept a late failure from the matching subscriber", () => {
  const { query, report, loading, status } = setup();
  const oldRequest = query();
  vi.advanceTimersByTime(1000);
  const requestId = query();
  expect(loading(oldRequest)).toBeUndefined();
  expect(status(oldRequest, "Unhandled promise rejection in preview.")).toBeUndefined();
  vi.advanceTimersByTime(500);
  expect(report.mock.calls).toEqual([[{ status: "loading" }], [{ status: "loading" }]]);
  expect(status(requestId)).toEqual({ status: "ready" });
  vi.advanceTimersByTime(1500);
  expect(report).toHaveBeenCalledTimes(2);
  expect(status(requestId, "Preview script error.")).toEqual({ status: "error", message: "Preview script error." });
});

test("cleanup cancels a pending timeout and revokes its request", () => {
  const { handshake, query, report, loading, status } = setup();
  const requestId = query();
  handshake.reset();
  vi.advanceTimersByTime(1500);
  expect(report).toHaveBeenCalledTimes(1);
  expect(loading(requestId)).toBeUndefined();
  expect(status(requestId)).toBeUndefined();
});
