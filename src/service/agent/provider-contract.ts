import type { DeliveryEvidence, ConnectorOutcome } from '../../contracts/agent-delivery.js';
import type { AgentDeliveryErrorCode, AgentProviderId, AgentTarget, AgentTargetKey, ProviderDiscovery, SessionIde } from '../../contracts/agent-providers.js';
import type { AgentCommentDispatchPayload } from '../../embed/types.js';
import type { OrcaBrowserContext, OrcaPageEnrollment, orcaLegacyEnrollment, orcaModernEnrollment } from '../../contracts/orca-browser-context.js';
import type { OrcaPageContext } from './orca-editor-tabs.js';
import type { OrcaIdentity } from './orca-recipient.js';

export type AgentBrowser = { session: string; origin: string; userAgent: string; hostEnabled: boolean; sessionIde?: SessionIde; revalidate?: boolean;
  orcaContext?: OrcaBrowserContext; orcaPages?: Map<string, Promise<OrcaPageContext | null>>; preferencePrincipal?: string; followOrcaCurrent?: boolean;
  orcaPageProof?: string; orcaEnrollment?: OrcaPageEnrollment;
  reportOrcaPageProof?: (proof: string) => void; reportOrcaEnrollment?: (status: typeof orcaLegacyEnrollment | typeof orcaModernEnrollment) => void };
export type ProjectBinding = { instanceId: string; projectId: string };
export type TargetIdentity = { projectId: string; createdAt: string } | OrcaIdentity;
export type TargetDiscoveryContext = AgentBrowser & {
  workingCopyId: string; root: string; preferenceSession?: string; orcaPage?: OrcaPageContext | null; binding?: ProjectBinding; selectedTarget?: AgentTargetKey; verifyWorktree?: boolean;
  selectingTarget?: boolean; verifiedRetryTarget?: AgentTargetKey; requireOrcaDefault?: boolean; orcaWorktree?: string;
};
export type DiscoveredTarget = { target: AgentTarget; identity?: TargetIdentity };
export type ProviderTargets = { provider: ProviderDiscovery; targets: DiscoveredTarget[]; defaultTarget?: AgentTargetKey; requiresExplicitSelection?: boolean; currentOrcaLabel?: string };
export type DeferredDispatch =
  | { deferred: 'host-bridge'; payload: AgentCommentDispatchPayload }
  | { deferred: 'orca-bridge' };
export type PreparedTransport = {
  evidence?: DeliveryEvidence;
  send(signal?: AbortSignal): Promise<ConnectorOutcome | DeferredDispatch>;
  finish?(rejected: boolean): Promise<void>;
};
export type ResolvedAgentTarget = DiscoveredTarget & {
  canonicalKey?: AgentTargetKey;
  payloadHost: AgentCommentDispatchPayload['host'];
  prepare(payload: AgentCommentDispatchPayload, attempt: number): Promise<PreparedTransport>;
};

export interface AgentConnector {
  readonly providerId: AgentProviderId;
  listTargets(context: TargetDiscoveryContext): Promise<ProviderTargets>;
  resolveTarget(key: AgentTargetKey, context: TargetDiscoveryContext, identity?: TargetIdentity): Promise<ResolvedAgentTarget>;
  close?(): void;
}

export class AgentProviderError extends Error {
  constructor(readonly code: AgentDeliveryErrorCode, readonly retry: 'same-target' | 'none' = 'same-target',
    readonly scopedTarget?: AgentTargetKey) {
    super(code);
  }
}
