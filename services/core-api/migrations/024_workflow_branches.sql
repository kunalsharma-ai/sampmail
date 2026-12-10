-- Workflow builder: automation emails can count opens and clicks (for "opened the email?" branches).
ALTER TABLE automations ADD COLUMN track boolean NOT NULL DEFAULT true;
