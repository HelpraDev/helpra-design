import type { ArtboardApprovalItem, ArtboardApproval } from "../../contracts/artboard-approval.js";
import type { Topology } from "../models.js";
import { patchTopologyApprovals } from "./approvalUtils.js";

export interface ApprovalCommitUpdate {
  workingCopyId: string;
  reviewSequence: number;
  updated: readonly ArtboardApprovalItem[];
}

export function createApprovalOrder() {
  const known = new Map<string, { sequence: number; approval?: ArtboardApproval | null }>();
  return {
    accept({ reviewSequence, updated }: ApprovalCommitUpdate) {
      // A later batch need not include all the boards in an earlier batch.
      return updated.filter(item => {
        const previous = known.get(item.artboardId);
        if (previous && previous.sequence >= reviewSequence) return false;
        known.set(item.artboardId, { sequence: reviewSequence, approval: item.approval });
        return true;
      });
    },
    merge(topology: Topology, sequences: ReadonlyMap<string, number>) {
      const retained = topology.artboards.flatMap(({ value }) => {
        const sequence = sequences.get(value.id);
        const previous = known.get(value.id);
        if (previous && (sequence === undefined || previous.sequence > sequence)) {
          return [{ artboardId: value.id, approval: previous.approval }];
        }
        if (sequence !== undefined) known.set(value.id, { sequence, approval: value.approval });
        return [];
      });
      return patchTopologyApprovals(topology, retained);
    },
  };
}
