-- Services this server uses (webmail, SampMail's own email, spam checker), set in Super Admin. A row replaces the
-- matching environment variables, also when its value is null (switched off). Secrets are sealed with SAMPMAIL_SECRET_KEY.
CREATE TABLE platform_settings (
  key         text PRIMARY KEY CHECK (key IN ('webmail', 'system_mail', 'spam_checker')),
  value       jsonb,
  secret_enc  text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
