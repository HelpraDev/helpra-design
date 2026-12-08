import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

type Event =
  | { entity: 'invitation'; action: 'invitation_created' | 'invitation_rotated' | 'invitation_revoked' |
    'invitation_accepted' | 'invitation_delivery_retried' }
  | { entity: 'user'; action: 'role_changed' | 'user_disabled' | 'password_changed' | 'email_change_started' |
    'old_email_verified' | 'email_changed' | 'recovery_issued' | 'recovery_completed' }
  | { entity: 'user'; action: 'admin_recovered_locally'; channel: 'cli' }
  | { entity: 'role'; action: 'role_created' | 'role_updated' | 'role_retired' }
  | { entity: 'personal_credential'; action: 'pat_created' | 'pat_revoked' | 'device_connected' | 'device_revoked' | 'refresh_reused' }
  | { entity: 'membership'; action: 'membership_assigned' | 'membership_updated' | 'membership_removed' };

export function securityEvent(db: DatabaseSync, event: Event & { id: string; actorId: string; now: number }): void {
  // Keep account and credential identifiers for audit without storing addresses, passwords or bearer material.
  db.prepare(`
    INSERT INTO project_events (event_id, entity_kind, entity_id, action, actor_id, actor_display, actor_kind, channel, at)
    VALUES (?, ?, ?, ?, ?, ?, 'human', ?, ?)
  `).run(randomUUID(), event.entity, event.id, event.action, event.actorId, event.actorId,
    'channel' in event ? event.channel : 'http', event.now);
}
