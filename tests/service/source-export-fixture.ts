import type { ExportWriteBudget } from '../../src/source-export/capacity.js';

export const unlimitedExportBudget: ExportWriteBudget = {
 beforeWrite: async () => {}, wrote() {}, createInode: async () => {}, finishFile() {},
};
