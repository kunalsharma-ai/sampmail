-- Signatures written in the HTML editor (the plain-text one stays for text-only mail apps and older clients).
ALTER TABLE mailbox_settings ADD COLUMN IF NOT EXISTS signature_html TEXT;
