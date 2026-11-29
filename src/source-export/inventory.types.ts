export interface ExportInventoryMember {
 path: string;
 source: 'project' | 'review-checkpoint';
 relative: string;
 size: number;
 sha256: string;
}

export interface HistoryInventory {
 revisions: string[];
 members: ExportInventoryMember[];
}
