export const pendingInvitation = 'i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?';
export const activeInvitation = `${pendingInvitation}
  AND NOT EXISTS (SELECT 1 FROM users WHERE email_key = i.bound_email_key)`;
