-- Super admin: the platform team can suspend an organisation (abuse, fraud, a legal request). A suspended
-- organisation's people can still sign in and read their mail, but nothing more is sent: API and SMTP sends,
-- campaigns, automation and shared inbox replies are refused, queued messages are held, and its mailboxes can't
-- send through Postfix (mail_sender_logins below).
ALTER TABLE organisations ADD COLUMN suspended_at timestamptz, ADD COLUMN suspended_reason text;

CREATE OR REPLACE VIEW mail_sender_logins AS
  SELECT u.username AS address, u.username AS login
    FROM mail_users u JOIN mailboxes m ON m.address::text = u.username JOIN organisations o ON o.id = m.org_id
   WHERE o.suspended_at IS NULL
  UNION ALL
  SELECT a.address::text, m.address::text
    FROM mail_aliases a JOIN mailboxes m ON m.address = ANY (a.destinations) AND m.status = 'active'
    JOIN domains d ON d.id = a.domain_id JOIN organisations o ON o.id = m.org_id
   WHERE d.verified_at IS NOT NULL AND o.suspended_at IS NULL;
