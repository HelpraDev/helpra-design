import type { ApplyChangesInput } from '../contracts/project.js';

export interface WorkspaceOptions {
  stateDir: string;
  registryDir?: string;
  uiSessionsDir?: string;
  watch?: boolean;
  sourceReadOnly?: boolean;
  managedRegistry?: boolean;
  sharedPackages?: boolean;
  onSubscriberError?: (error: unknown) => void;
}
export type SourceMutationGuard = (input: ApplyChangesInput) => Promise<(() => Promise<void>) | undefined>;
