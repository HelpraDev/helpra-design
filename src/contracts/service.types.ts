import type { OperationName } from './operations.js';
import type { PublicationMetadata } from './publication.types.js';

export const legacyServiceModes = ['local', 'server', 'remote'] as const;
export type LegacyServiceMode = typeof legacyServiceModes[number];
export type ServiceMode = LegacyServiceMode | 'external';
export type ServiceAuthMode = 'trusted_local' | 'electron_embed' | 'remote_session' | 'external_session';
export interface ServiceIdentity {
 actor: 'human' | 'agent';
 mode: ServiceMode;
 authMode: ServiceAuthMode;
 previewOrigin: string;
 embedParentOrigin?: string;
 localDirectoryPicker?: boolean;
 projectsDirectory?: string;
 operations: OperationName[];
 publication?: PublicationMetadata[];
}
