import type { DatabaseSync } from 'node:sqlite';
import type { AccountCommand } from './account-protocol.js';
import { AccountSecrets } from './account-secrets.js';
import type { ExternalKeySource } from './integrations/keyring.js';
import { confirmEmailLink, inspectEmailLink, recoverAdminLocally, startEmailChange, startRecovery, verifyOldCode } from './email-changes.js';
import { acceptInvitation, inspectInvitation, issueInvitation, listInvitations, retryInvitation, revokeInvitation } from './invitations.js';
import { inTransaction } from './auth-store.js';
import { checkMailClaim, claimMail, finishMail, pruneAccountSecrets } from './mail-outbox.js';
import { findCandidates, listAccessProjects, listProjectMembers, personProjects, projectMemberCounts } from './memberships.js';
import { changePerson, listPeople } from './people.js';
import { beginReauth, changeName, changePassword, readProfile, recordReauthFailure } from './profile.js';

export function createAccountStore(db: DatabaseSync, keys: ExternalKeySource) {
  return async (input: AccountCommand): Promise<unknown> => {
    const key = accountKeyUse(input);
    const ring = key && await keys(key === 'create');
    return accountStore(db, ring ? new AccountSecrets(ring) : undefined, input);
  };
}

function accountKeyUse(input: AccountCommand): 'read' | 'create' | undefined {
  switch (input.action) {
    case 'claimMail':
    case 'verifyOldCode': return 'read';
    case 'startEmailChange':
    case 'retryInvitation': return 'create';
    case 'createInvitation': return input.mailVersion && input.email ? 'create' : undefined;
    case 'rotateInvitation': return input.mailVersion ? 'create' : undefined;
    case 'confirmEmailLink': return input.transportVersion ? 'create' : undefined;
  }
}

function accountStore(db: DatabaseSync, secrets: AccountSecrets | undefined, input: AccountCommand): unknown {
  switch (input.action) {
    case 'listPeople': return listPeople(db, input);
    case 'personProjects': return personProjects(db, input);
    case 'listAccessProjects': return listAccessProjects(db, input);
    case 'projectMemberCounts': return projectMemberCounts(db, input);
    case 'listProjectMembers': return listProjectMembers(db, input);
    case 'findCandidates': return findCandidates(db, input);
    case 'changePersonRole':
    case 'disablePerson': return changePerson(db, input);
    case 'listInvitations': return listInvitations(db, input);
    case 'createInvitation':
    case 'rotateInvitation': return issueInvitation(db, secrets, input);
    case 'retryInvitation': return retryInvitation(db, secrets, input);
    case 'revokeInvitation': return revokeInvitation(db, input);
    case 'inspectInvitation': return inspectInvitation(db, input);
    case 'acceptInvitation': return acceptInvitation(db, input);
    case 'beginReauth': return beginReauth(db, input);
    case 'recordReauthFailure': return recordReauthFailure(db, input);
    case 'readProfile': return readProfile(db, input);
    case 'changeName': return changeName(db, input);
    case 'changePassword': return changePassword(db, input);
    case 'startEmailChange': return startEmailChange(db, secrets, input);
    case 'verifyOldCode': return verifyOldCode(db, secrets, input);
    case 'inspectEmailLink': return inspectEmailLink(db, input);
    case 'confirmEmailLink': return confirmEmailLink(db, secrets, input);
    case 'startRecovery': return startRecovery(db, input);
    case 'recoverAdminLocally': return recoverAdminLocally(db, input);
    case 'pruneAccountSecrets': return inTransaction(db, () => pruneAccountSecrets(db, input.now));
    case 'claimMail': return claimMail(db, secrets, input);
    case 'checkMailClaim': return checkMailClaim(db, input);
    case 'finishMail': return finishMail(db, input);
  }
}
