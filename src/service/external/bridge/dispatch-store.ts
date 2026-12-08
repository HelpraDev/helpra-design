import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { pooledReplies } from '../../agent/comment-pool.js';
import { inTransaction } from '../auth-store.js';
import { checkLease, settleStalePrepared } from './leases.js';
import { receiptStatusSchema, storedReceiptSchema, type BridgeAction, type BridgePeer, type BridgeReceiptStatus, type BridgeWorkKey } from './protocol.js';
import { matchesTarget } from './targets.js';

const statusColumns = `dispatch_receipts.id AS dispatchId, owner_id AS ownerId, install_id AS installId, credential_ref AS credentialRef,
  project_key AS projectKey, wc_id AS workingCopyId, thread_id AS threadId, message_id AS messageId,
  destination_json AS destination, attempt, generation, started_generation AS startedGeneration,
  state, external_receipt AS report, updated_at AS updatedAt, message_hash AS messageHash`;
const payloadColumns = 'snapshot_json AS payload, payload_hash AS payloadHash';
const logicalKey = 'owner_id = ? AND project_key = ? AND wc_id = ? AND thread_id = ? AND message_id = ?';
const peerKey = 'owner_id = ? AND install_id = ? AND credential_ref = ?';
const workKey = 'id = ? AND attempt = ? AND payload_hash = ?';
const peerParams = (peer: BridgePeer) => [peer.ownerId, peer.installId, peer.credentialRef] as const;
const workParams = ({ dispatchId, attempt, payloadHash }: BridgeWorkKey) => [dispatchId, attempt, payloadHash] as const;
type ReceiptIdentity = Omit<BridgeAction<'receipt'>, 'action'>;
const receiptParams = ({ ownerId, projectKey, workingCopyId, threadId, messageId }: ReceiptIdentity) =>
  [ownerId, projectKey, workingCopyId, threadId, messageId] as const;
const pendingLimit = 32;

function canQueue(db: DatabaseSync, installation: Pick<BridgeReceiptStatus, 'ownerId' | 'installId' | 'credentialRef'>, now: number) {
  if (settleStalePrepared(db, installation, now) !== installation.credentialRef) return false;
  return Number(db.prepare(`SELECT count(*) AS total FROM dispatch_receipts
    WHERE owner_id = ? AND install_id = ? AND state IN ('prepared', 'started')`).get(installation.ownerId, installation.installId)?.total) < pendingLimit;
}

function decoded(row: Record<string, SQLOutputValue>) {
  return { ...row, destination: JSON.parse(String(row.destination)), report: JSON.parse(String(row.report)) };
}

export function readReceipt(db: DatabaseSync, input: ReceiptIdentity) {
  const row = db.prepare(`SELECT ${statusColumns} FROM dispatch_receipts WHERE ${logicalKey}`)
    .get(...receiptParams(input));
  return row ? receiptStatusSchema.parse(decoded(row)) : null;
}

function isFenced(db: DatabaseSync, input: ReceiptIdentity): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM canvas_task_fences WHERE ${logicalKey}`).get(...receiptParams(input)));
}

export function readCanvasTaskReceipt(db: DatabaseSync, input: BridgeAction<'canvasTaskReceipt'>) {
  const read = () => readReceipt(db, input) ?? (isFenced(db, input) ? 'fenced' as const : null);
  if (!input.fence) return read();
  return inTransaction(db, () => {
    const recorded = read();
    if (recorded) return recorded;
    // The prepare transaction checks the same identity before writing the first receipt.
    db.prepare('INSERT INTO canvas_task_fences (owner_id, project_key, wc_id, thread_id, message_id) VALUES (?, ?, ?, ?, ?)')
      .run(...receiptParams(input));
    return 'fenced' as const;
  });
}

function pooledReceipts(db: DatabaseSync, { ownerId, projectKey, workingCopyId, threadId }: Omit<BridgeAction<'statuses'>, 'action'>,
  replyId: string | null = null) {
  return db.prepare(`SELECT ${statusColumns}, json_extract(message.value, '$.messageId') AS pooledMessageId,
    json_extract(message.value, '$.root') AS pooledRoot
    FROM dispatch_receipts
    JOIN json_each(snapshot_json, '$.commentPool.artboards') AS artboard
    JOIN json_each(artboard.value, '$.threads') AS thread
    JOIN json_each(json_insert(coalesce(json_extract(thread.value, '$.replies'), '[]'), '$[#]',
      json_object('messageId', json_extract(thread.value, '$.messageId'), 'root', 1))) AS message
    WHERE owner_id = ? AND project_key = ? AND wc_id = ? AND thread_id GLOB 'canvas-task-*'
      AND (state IN ('prepared', 'started', 'unknown') OR json_extract(external_receipt, '$.outcome.status') IN ('accepted', 'queued'))
      AND json_extract(thread.value, '$.threadId') = ? AND pooledMessageId IS NOT NULL
      AND (? IS NULL OR (pooledMessageId = ? AND json_extract(message.value, '$.root') IS NULL))
      AND (json_extract(message.value, '$.root') IS NULL OR state = 'settled')
    ORDER BY updated_at DESC`).all(ownerId, projectKey, workingCopyId, threadId, replyId, replyId);
}

function blocksDelivery(receipt: BridgeReceiptStatus | null | undefined) {
  return Boolean(receipt && receipt.report?.outcome.status !== 'failed');
}

export function listReceipts(db: DatabaseSync, scope: BridgeAction<'statuses'>) {
  const { ownerId, projectKey, workingCopyId, threadId } = scope;
  const direct = db.prepare(`SELECT ${statusColumns} FROM dispatch_receipts
    WHERE owner_id = ? AND project_key = ? AND wc_id = ? AND thread_id = ? ORDER BY created_at`)
    .all(ownerId, projectKey, workingCopyId, threadId).map(row => receiptStatusSchema.parse(decoded(row)));
  const byMessage = new Map(direct.map(receipt => [receipt.messageId, receipt]));
  for (const { pooledMessageId, pooledRoot, ...row } of pooledReceipts(db, scope)) {
    const receipt = receiptStatusSchema.parse({ ...decoded(row), messageId: pooledMessageId });
    const current = byMessage.get(receipt.messageId);
    const outcome = current?.report?.outcome.status;
    if (pooledRoot ? outcome !== 'accepted' && outcome !== 'queued' : !blocksDelivery(current)) {
      byMessage.set(receipt.messageId, { ...receipt, report: receipt.report && { outcome: receipt.report.outcome } });
    }
  }
  return [...byMessage.values()];
}

export function prepareReceipt(db: DatabaseSync, input: BridgeAction<'prepare'>) {
  return inTransaction(db, () => {
    const prior = readReceipt(db, input);
    if (prior) return prior;
    if (isFenced(db, input)) return 'fenced' as const;
    const { ownerId, installId, credentialRef, projectKey, workingCopyId, threadId, messageId, dispatchId, destination,
      payloadHash, payload, messageHash, attempt, now } = input;
    if (!canQueue(db, input, now) || !matchesTarget(db, ownerId, input, destination, now)) return null;
    const scope = { ownerId, projectKey, workingCopyId };
    for (const reply of pooledReplies(payload)) {
      const target = { ...scope, ...reply };
      if (blocksDelivery(readReceipt(db, target)) || pooledReceipts(db, target, reply.messageId).length) return 'reply-reserved' as const;
    }
    if (!payload.commentPool && !payload.canvasTask && pooledReceipts(db, { ...scope, threadId }, messageId).length) {
      return 'reply-reserved' as const;
    }
    db.prepare(`INSERT INTO dispatch_receipts (owner_id, install_id, credential_ref, project_key, wc_id, thread_id,
      message_id, id, destination_json, payload_hash, snapshot_json, message_hash, attempt, generation, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'prepared', ?, ?)`).run(ownerId, installId, credentialRef,
      projectKey, workingCopyId, threadId, messageId, dispatchId, JSON.stringify(destination), payloadHash,
      JSON.stringify(payload), messageHash, attempt, now, now);
    return readReceipt(db, input);
  });
}

export function retryReceipt(db: DatabaseSync, input: BridgeAction<'retry'>) {
  return inTransaction(db, () => {
    const prior = readReceipt(db, input);
    const outcome = prior?.report?.outcome;
    if (!prior || (outcome?.status !== 'unknown' && !(outcome?.status === 'failed' && outcome.retry === 'same-target'))
      || !canQueue(db, prior, input.now) || !matchesTarget(db, prior.ownerId, prior, prior.destination, input.now)) return null;
    if (pooledReceipts(db, input, input.messageId).length) return 'reply-reserved' as const;
    const changed = db.prepare(`UPDATE dispatch_receipts SET attempt = attempt + 1, generation = 0, started_generation = NULL,
      state = 'prepared', external_receipt = NULL, updated_at = ? WHERE ${logicalKey} AND id = ? AND attempt = ?`)
      .run(input.now, input.ownerId, input.projectKey, input.workingCopyId, input.threadId, input.messageId,
        input.dispatchId, input.attempt);
    return changed.changes ? readReceipt(db, input) : null;
  });
}

export function nextWork(db: DatabaseSync, { peer, now }: BridgeAction<'next'>) {
  if (!checkLease(db, peer, now)) return null;
  const row = db.prepare(`SELECT ${statusColumns}, ${payloadColumns} FROM dispatch_receipts WHERE ${peerKey} AND
    (state = 'prepared' OR (state = 'unknown' AND external_receipt IS NULL AND started_generation IS NOT NULL AND generation <> ?))
    ORDER BY (state = 'prepared'), created_at, id LIMIT 1`).get(...peerParams(peer), peer.generation);
  return row ? storedReceiptSchema.parse({ ...decoded(row), payload: JSON.parse(String(row.payload)) }) : null;
}

export function offerWork(db: DatabaseSync, input: BridgeAction<'offer'>) {
  return inTransaction(db, () => {
    const { peer, now } = input;
    return Boolean(checkLease(db, peer, now) && db.prepare(`
      UPDATE dispatch_receipts SET generation = ?, updated_at = ?
      WHERE ${peerKey} AND ${workKey} AND (state = 'prepared' OR (state = 'unknown' AND external_receipt IS NULL
        AND started_generation IS NOT NULL AND generation <> ?))
    `).run(peer.generation, now, ...peerParams(peer), ...workParams(input), peer.generation).changes);
  });
}

export function startWork(db: DatabaseSync, input: BridgeAction<'started'>) {
  return inTransaction(db, () => {
    const { peer, now } = input;
    return Boolean(checkLease(db, peer, now) && db.prepare(`
      UPDATE dispatch_receipts SET started_generation = ?, state = 'started', updated_at = ?
      WHERE ${peerKey} AND ${workKey} AND generation = ? AND state = 'prepared'
    `).run(peer.generation, now, ...peerParams(peer), ...workParams(input), peer.generation).changes);
  });
}

export function readOfferedWork(db: DatabaseSync, input: BridgeAction<'offered'>) {
  const { peer, now } = input;
  if (!checkLease(db, peer, now)) return null;
  const row = db.prepare(`SELECT ${statusColumns}, ${payloadColumns} FROM dispatch_receipts
    WHERE ${peerKey} AND ${workKey} AND generation = ? AND state = 'prepared'`)
    .get(...peerParams(peer), ...workParams(input), peer.generation);
  return row ? storedReceiptSchema.parse({ ...decoded(row), payload: JSON.parse(String(row.payload)) }) : null;
}

export function finishWork(db: DatabaseSync, input: BridgeAction<'result'> | BridgeAction<'decline'>) {
  return inTransaction(db, () => {
    const { peer, now, report, action } = input;
    if (!checkLease(db, peer, now)) return false;
    const state = report.outcome.status === 'unknown' ? 'unknown' : 'settled';
    const serialized = JSON.stringify(report);
    const id = [...peerParams(peer), ...workParams(input), peer.generation] as const;
    const allowed = action === 'decline' ? "state = 'prepared'" : "state IN ('started', 'unknown') AND started_generation IS NOT NULL";
    const result = db.prepare(`UPDATE dispatch_receipts SET state = ?, external_receipt = ?, updated_at = ?
      WHERE ${peerKey} AND ${workKey} AND generation = ? AND external_receipt IS NULL AND (${allowed})`)
      .run(state, serialized, now, ...id);
    return Boolean(result.changes || db.prepare(`SELECT 1 FROM dispatch_receipts WHERE ${peerKey} AND ${workKey}
      AND generation = ? AND external_receipt = ?`).get(...id, serialized));
  });
}
