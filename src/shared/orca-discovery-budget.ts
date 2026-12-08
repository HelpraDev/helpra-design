export const orcaCliCommandTimeoutMs = 3000;

// worktree ps → tab current → tab list fallback → terminal list → parallel agent show calls.
export const orcaDiscoveryCliBudgetMs = 5 * orcaCliCommandTimeoutMs;
export const orcaDiscoveryServerTimeoutMs = orcaDiscoveryCliBudgetMs + 500;

export const orcaCurrentTopologyWaves = 2;
export const orcaCurrentTopologyTimeoutMs = (orcaCurrentTopologyWaves * 2 + 1) * orcaCliCommandTimeoutMs + 500;
