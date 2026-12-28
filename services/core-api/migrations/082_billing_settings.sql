-- SampMail's own invoice details and payment gateway, set in Super Admin. One row; without it, the SELLER_* and
-- RAZORPAY_* environment variables apply. Secrets are sealed with SAMPMAIL_SECRET_KEY.
CREATE TABLE platform_billing_settings (
  only_row              boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  seller                jsonb NOT NULL,
  razorpay_key_id       text,
  razorpay_secret_enc   text,
  razorpay_webhook_enc  text,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (razorpay_key_id IS NULL OR razorpay_secret_enc IS NOT NULL)
);
