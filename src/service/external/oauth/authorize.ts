import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { permissionSchema, projectPermissionsSchema } from '../../../contracts/external-access.js';
import { personalIdentitySchema } from '../../../contracts/external-credentials.js';
import { secretDigest } from '../sessions.js';
import { codeLifetime, consentLifetime, issueGrant, opaqueSecret, storedGrantRequest } from './grants.js';
import type { OAuthAction } from './protocol.js';

const pending = storedGrantRequest.extend({
  id: z.uuid(), owner_id: z.uuid(), epoch: z.number().int(), consent_nonce: z.string(),
  session_digest: z.string(), expires_at: z.number(), status: z.string(),
});
const browserRequest = pending.extend({ redirect_uri: z.string(), challenge: z.string(), state: z.string() });
type Pending = z.infer<typeof pending>;
type BrowserRequest = z.infer<typeof browserRequest>;
type BrowserCommand = OAuthAction<'prepareBrowser' | 'prepareDevice' | 'decide'>;
type RequestTable = 'oauth_requests' | 'device_codes';

export function consentIdentity(db: DatabaseSync, input: BrowserCommand) {
  const row = db.prepare(`
    SELECT u.id, u.name, u.email_display AS email, u.global_role AS globalRole, u.default_project_role AS defaultRole
    FROM browser_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.digest = ? AND s.user_id = ? AND s.epoch = ? AND u.auth_epoch = s.epoch AND s.revoked_at IS NULL
      AND s.idle_expires_at > ? AND s.expires_at > ? AND u.state = 'active' AND u.recovery_required = 0
  `).get(input.sessionDigest, input.ownerId, input.epoch, input.now, input.now);
  return row ? personalIdentitySchema.parse(row) : null;
}

function currentAccess(db: DatabaseSync, user: NonNullable<ReturnType<typeof consentIdentity>>) {
  if (user.globalRole === 'Admin') return { permissions: permissionSchema.options, role: null, multipleRoles: false };
  const rows = db.prepare(`
    SELECT DISTINCT r.role_id AS id, r.name, r.permissions_json FROM project_members m
    JOIN projects p ON m.project_key = p.project_key
    JOIN roles r ON r.role_id = COALESCE(m.override_role, m.joined_role)
    WHERE m.user_id = ? AND p.lifecycle = 'active' AND r.retired_at IS NULL
  `).all(user.id);
  const defaultRole = rows.length === 0 ? db.prepare('SELECT role_id AS id, name FROM roles WHERE role_id = ?').get(user.defaultRole) : undefined;
  const role = rows.length === 1 ? rows[0] : defaultRole;
  return { permissions: [...new Set(rows.flatMap(row => projectPermissionsSchema.parse(JSON.parse(String(row.permissions_json)))))],
    role: role ? { id: String(role.id), name: String(role.name) } : null, multipleRoles: rows.length > 1 };
}

export function consentView(db: DatabaseSync, kind: 'browser' | 'device', row: Pending,
  user: NonNullable<ReturnType<typeof consentIdentity>>, compareCode?: string) {
  return { id: row.id, kind, nonce: row.consent_nonce, deviceLabel: row.label, user,
    scopes: row.scopes, resources: row.resources, ...currentAccess(db, user),
    ...(compareCode ? { compareCode } : {}) };
}

export function bindConsent(db: DatabaseSync, table: RequestTable, id: string, input: BrowserCommand) {
  const nonce = opaqueSecret();
  const bound = db.prepare(`
    UPDATE ${table} SET session_digest = ?, owner_id = ?, epoch = ?, consent_nonce = ?
    WHERE id = ? AND status = 'pending' AND (owner_id IS NULL OR (owner_id = ? AND epoch = ?))
    RETURNING *
  `).get(input.sessionDigest, input.ownerId, input.epoch, nonce, id, input.ownerId, input.epoch);
  return bound ? pending.parse(bound) : null;
}

function matchesBrowserRequest(row: BrowserRequest, input: OAuthAction<'prepareBrowser'>): boolean {
  return row.status === 'pending' && row.expires_at > input.now && row.owner_id === input.ownerId && row.epoch === input.epoch &&
    row.redirect_uri === input.redirectUri && row.challenge === input.challenge && row.label === input.label &&
    row.scopes.join() === input.scopes.join() && row.resources.join() === input.resources.join();
}

export function prepareBrowser(db: DatabaseSync, input: OAuthAction<'prepareBrowser'>) {
  const user = consentIdentity(db, input);
  if (!user) return null;
  const existing = db.prepare('SELECT * FROM oauth_requests WHERE issuer = ? AND client_id = ? AND state = ?')
    .get(input.issuer, input.clientId, input.state);
  if (existing) {
    const row = browserRequest.parse(existing);
    if (!matchesBrowserRequest(row, input)) return null;
    const bound = row.session_digest === input.sessionDigest ? row : bindConsent(db, 'oauth_requests', row.id, input);
    return bound && consentView(db, 'browser', bound, user);
  }
  // Mutating this endpoint requires a live browser session; cap its outstanding requests.
  if (Number(db.prepare(`SELECT count(*) AS total FROM oauth_requests WHERE owner_id = ? AND expires_at > ?`)
    .get(input.ownerId, input.now)?.total) >= 64) return null;
  const row = db.prepare(`
    INSERT INTO oauth_requests (id, issuer, client_id, redirect_uri, challenge, state, scopes, resources, label,
      consent_nonce, session_digest, owner_id, epoch, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `).get(randomUUID(), input.issuer, input.clientId, input.redirectUri, input.challenge, input.state, JSON.stringify(input.scopes),
    JSON.stringify(input.resources), input.label, opaqueSecret(), input.sessionDigest, input.ownerId, input.epoch, input.now + consentLifetime);
  return consentView(db, 'browser', pending.parse(row), user);
}

export function decide(db: DatabaseSync, input: OAuthAction<'decide'>) {
  if (!consentIdentity(db, input)) return null;
  const table = input.kind === 'browser' ? 'oauth_requests' : 'device_codes';
  const status = input.allow ? 'approved' : 'denied';
  const row = db.prepare(`
    UPDATE ${table} SET status = ?
    WHERE id = ? AND issuer = ? AND consent_nonce = ? AND session_digest = ? AND owner_id = ? AND epoch = ?
      AND status = 'pending' AND expires_at > ?
    RETURNING *
  `).get(status, input.id, input.issuer, input.nonce, input.sessionDigest, input.ownerId, input.epoch, input.now);
  if (!row) return null;
  if (input.kind === 'device') return {};
  const authorized = browserRequest.parse(row);
  const redirect = new URL(authorized.redirect_uri);
  redirect.searchParams.set('state', authorized.state);
  redirect.searchParams.set('iss', input.issuer);
  if (!input.allow) redirect.searchParams.set('error', 'access_denied');
  else {
    const code = opaqueSecret();
    db.prepare('INSERT INTO oauth_codes(digest, request_id, expires_at) VALUES (?, ?, ?)')
      .run(secretDigest(code), input.id, Math.min(authorized.expires_at, input.now + codeLifetime));
    redirect.searchParams.set('code', code);
  }
  return { redirectTo: redirect.href };
}

export function redeemCode(db: DatabaseSync, input: OAuthAction<'redeemCode'>) {
  const row = db.prepare(`
    SELECT r.* FROM oauth_codes c JOIN oauth_requests r ON r.id = c.request_id JOIN users u ON u.id = r.owner_id
    WHERE c.digest = ? AND c.used_at IS NULL AND c.expires_at > ? AND r.status = 'approved' AND r.expires_at > ?
      AND r.issuer = ? AND r.client_id = ? AND r.redirect_uri = ? AND r.challenge = ?
      AND u.auth_epoch = r.epoch AND u.state = 'active' AND u.recovery_required = 0
  `).get(input.digest, input.now, input.now, input.issuer, input.clientId, input.redirectUri, input.challenge);
  if (!row) return { error: 'invalid_grant' };
  const authorized = pending.parse(row);
  if (!authorized.resources.includes(input.resource)) return { error: 'invalid_target' };
  const { grantId, tokens } = issueGrant(db, authorized, input.resource, input.now, 'browser');
  db.prepare('UPDATE oauth_codes SET used_at = ?, grant_id = ? WHERE digest = ?').run(input.now, grantId, input.digest);
  db.prepare("UPDATE oauth_requests SET status = 'consumed' WHERE id = ?").run(authorized.id);
  return tokens;
}
