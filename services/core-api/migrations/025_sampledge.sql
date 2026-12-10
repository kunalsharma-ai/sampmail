-- Sampledge products on SampMail Core: which product a module belongs to, and privacy for health panels.

-- One module per product in an organisation. NULL for modules that aren't a Sampledge product.
ALTER TABLE mail_modules ADD COLUMN product text CHECK (product ~ '^[a-z0-9][a-z0-9-]{1,40}$');
CREATE UNIQUE INDEX mail_modules_org_product_idx ON mail_modules (org_id, product) WHERE product IS NOT NULL;

-- Enhanced privacy (MyHealthOpinions): message bodies are erased once a message is finished
-- (accepted, failed, expired or suppressed), so stored mail can't reveal anything about a panellist.
ALTER TABLE mail_modules ADD COLUMN redact_bodies boolean NOT NULL DEFAULT false;
