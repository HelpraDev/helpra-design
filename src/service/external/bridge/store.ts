import type { DatabaseSync } from 'node:sqlite';
import { checkLease, disconnectLease, heartbeat, readPresence, recoverLeases, registerLease } from './leases.js';
import { finishWork, listReceipts, nextWork, offerWork, prepareReceipt, readCanvasTaskReceipt, readOfferedWork, readReceipt,
  retryReceipt, startWork } from './dispatch-store.js';
import type { BridgeCommand } from './protocol.js';
import { readSelection, saveSelection } from './targets.js';

export function bridgeStore(db: DatabaseSync, input: BridgeCommand): unknown {
  switch (input.action) {
    case 'recover': return recoverLeases(db, input);
    case 'register': return registerLease(db, input);
    case 'check': return checkLease(db, input.peer, input.now);
    case 'disconnect': return disconnectLease(db, input);
    case 'heartbeat': return heartbeat(db, input);
    case 'presence': return readPresence(db, input);
    case 'selection': return readSelection(db, input);
    case 'select': return saveSelection(db, input);
    case 'receipt': return readReceipt(db, input);
    case 'canvasTaskReceipt': return readCanvasTaskReceipt(db, input);
    case 'statuses': return listReceipts(db, input);
    case 'prepare': return prepareReceipt(db, input);
    case 'retry': return retryReceipt(db, input);
    case 'next': return nextWork(db, input);
    case 'offer': return offerWork(db, input);
    case 'offered': return readOfferedWork(db, input);
    case 'started': return startWork(db, input);
    case 'result': case 'decline': return finishWork(db, input);
  }
}
