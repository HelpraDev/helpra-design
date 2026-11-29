import type { OperationName } from './operations.js';
import type { PublicationMetadata } from './publication.types.js';

export type ServiceMode = 'local' | 'server' | 'remote';
export type ServiceAuthMode = 'trusted_local' | 'electron_embed' | 'remote_session';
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
