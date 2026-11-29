import type { PublicationStatusDirectories } from '../publication/publish-status.types.js';

export interface PublicationGatewayOptions {
 controlOrigin: string;
 mainOrigin: string;
 agentToken: string;
 publisherToken: string;
 directories: PublicationStatusDirectories;
}
