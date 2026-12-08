import { z } from 'zod';
import { agentDeliveryReceiptSchema, type AgentDeliveryState } from '../contracts/agent-delivery.js';
import { canvasTaskPath, canvasTaskReceiptNotFound, canvasTaskReceiptPath, canvasTaskReconciliationSchema,
  canvasTaskStatusSchema, type CanvasDeliveryRequest } from '../contracts/canvas-task.js';
import type { SessionIde } from '../contracts/agent-providers.js';
import type { DesignClient } from './api.js';
import { ApiError } from './ApiError.js';
import { captureNativeOrcaSelection, nativePayload, refreshRejectedAgentTarget, sendNative } from './agentDelivery.js';

const resultSchema = z.strictObject({ dispatch: agentDeliveryReceiptSchema });
const batchResultSchema = resultSchema.extend(nativePayload);
const canvasTaskSendTimeoutMs = 30_000;
const canvasTaskReconcileTimeoutMs = 16_000;

export async function readCanvasTaskDelivery(client: DesignClient, workingCopyId: string, operationId: string): Promise<AgentDeliveryState | null> {
  try {
    const receipt = await client.requestJson(canvasTaskReceiptPath(workingCopyId, operationId), {
      method: 'GET', agentContract: 2, signal: AbortSignal.timeout(3000),
    }, canvasTaskStatusSchema);
    return 'dispatch' in receipt ? receipt.dispatch.delivery : { phase: 'preparing' };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && error.code === canvasTaskReceiptNotFound) return null;
    throw error;
  }
}

export async function reconcileCanvasTaskDelivery(client: DesignClient, workingCopyId: string,
  operationId: string): Promise<AgentDeliveryState | 'fenced'> {
  const receipt = await readCanvasTaskDelivery(client, workingCopyId, operationId);
  if (receipt) return receipt;
  // An absent receipt alone cannot rule out a POST that is still on its way.
  const result = await client.requestJson(canvasTaskReceiptPath(workingCopyId, operationId) + '/fence', {
    method: 'POST', agentContract: 2, signal: AbortSignal.timeout(3000),
  }, canvasTaskReconciliationSchema);
  if ('fenced' in result) return 'fenced';
  return 'dispatch' in result ? result.dispatch.delivery : { phase: 'preparing' };
}

export async function sendCanvasTask(client: DesignClient, workingCopyId: string, task: CanvasDeliveryRequest, sessionIde: SessionIde, followCurrent?: boolean): Promise<AgentDeliveryState> {
  const path = canvasTaskPath(workingCopyId);
  const currentNativeSelection = captureNativeOrcaSelection(client, workingCopyId);
  const signal = AbortSignal.timeout(canvasTaskSendTimeoutMs);
  let posted: z.infer<typeof batchResultSchema>;
  try {
    posted = await client.requestJson(path, { method: 'POST', body: task, agentContract: 2, sessionIde, followCurrent, signal }, batchResultSchema);
  } catch (error) {
    if ('threads' in task && signal.aborted) {
      const delivery = await reconcileCanvasTaskDelivery(client, workingCopyId, task.operationId).catch(() => undefined);
      if (delivery === 'fenced') return { phase: 'settled', status: 'failed', code: 'agent_unavailable', retryable: true };
      const settled = await settleCanvasTaskDelivery(client, workingCopyId, task.operationId,
        delivery ?? { phase: 'preparing' }, canvasTaskReconcileTimeoutMs);
      if (settled.phase === 'settled') refreshRejectedAgentTarget(client, workingCopyId, task.destination, settled.code);
      return settled;
    }
    if (error instanceof ApiError) refreshRejectedAgentTarget(client, workingCopyId, task.destination, error.code);
    throw error;
  }
  const { dispatch } = posted;
  if (dispatch.delivery.phase === 'settled') {
    refreshRejectedAgentTarget(client, workingCopyId, dispatch.destination, dispatch.delivery.code);
  }
  if (posted.payload && posted.attempt && dispatch.destination.providerId === 'host') {
    // A lost acknowledgement can follow a successful native send.
    const result = await sendNative(client, posted.payload, posted.attempt, currentNativeSelection(posted.payload)).catch(() => undefined);
    if (!result) return dispatch.delivery;
    return result.status === 'delivered' ? { phase: 'settled', status: 'accepted', retryable: false }
      : result.errorCode === 'delivery_unknown' ? { phase: 'settled', status: 'unknown', retryable: false }
        : { phase: 'settled', status: 'failed', retryable: true };
  }
  if (client.identity?.mode !== 'external') return dispatch.delivery;
  return settleCanvasTaskDelivery(client, workingCopyId, task.operationId, dispatch.delivery, 8_000);
}

async function settleCanvasTaskDelivery(client: DesignClient, workingCopyId: string, operationId: string,
  delivery: AgentDeliveryState, timeout: number): Promise<AgentDeliveryState> {
  const deadline = Date.now() + timeout;
  while (delivery.phase !== 'settled' && Date.now() < deadline) {
    await new Promise<void>(resolve => setTimeout(resolve, 300));
    try {
      const receipt = await readCanvasTaskDelivery(client, workingCopyId, operationId);
      if (!receipt) break;
      delivery = receipt;
    } catch {
      // The receipt was saved. A transient status read must not invite a second send.
      break;
    }
  }
  return delivery;
}
