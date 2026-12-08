import { z } from 'zod';
import { scopedAgentTargetsSchema } from '../../src/contracts/agent-delivery.js';
import { providerDiscoverySchema } from '../../src/contracts/agent-providers.js';

// Already-open v2 editors validate these provider fields strictly.
const legacyProviderDiscoverySchema = providerDiscoverySchema.pick({ providerId: true, state: true, version: true });
export const baseRuntimeAgentTargetsSchema = scopedAgentTargetsSchema.omit({ currentOrcaLabel: true, orcaRestoration: true });
export const legacyScopedAgentTargetsSchema = baseRuntimeAgentTargetsSchema.extend({ providers: z.array(legacyProviderDiscoverySchema) });
