import { DesignError } from '../contracts/common.js';
import type { SnapshotReader } from '../contracts/project-read.types.js';

export class DescriptorReadBudget {
  private entries = 0;
  private remaining = 64 * 1024 * 1024;

  admit = (size: number): void => {
    this.remaining -= size;
    if (size > 4 * 1024 * 1024 || this.remaining < 0 || ++this.entries > 20_000) {
      throw new DesignError('resource_limit', 'Project topology exceeds the descriptor read budget');
    }
  };
}

export function boundedTopologyReader(reader: SnapshotReader): SnapshotReader {
  const budget = new DescriptorReadBudget();
  const admit = (path: string) => budget.admit(reader.members.get(path)?.size ?? 0);
  const readDescriptor = reader.readDescriptor?.bind(reader);
  return {
    ...reader,
    readFile: async path => { admit(path); return reader.readFile(path); },
    readDescriptor: readDescriptor && (async (path, tag, parse) => { admit(path); return readDescriptor(path, tag, parse); }),
  };
}
