import type { PublicationPublishJob } from '../contracts/publication-publish.types.js';

export interface PublicationStatusDirectories {
 identityDirectory: string;
 requestDirectory: string;
 reservationDirectory: string;
 recordDirectory: string;
 resultDirectory: string;
}
export interface ObservedPublicationJob {
 job: PublicationPublishJob;
 observedAt: string;
 source: 'reservation' | 'record';
}
