-- Paying invoices: online through a payment gateway (Razorpay), UPI to SampMail's UPI ID, or bank transfer.
-- Online payments are confirmed by the gateway. UPI and bank transfers are "claimed" by the customer with their
-- reference number (UTR) and confirmed by the platform team against the bank statement.
CREATE TABLE payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id         uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  org_id             uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  method             text NOT NULL CHECK (method IN ('online', 'upi', 'bank_transfer')),
  -- created: online checkout started; claimed: customer says they paid; confirmed: money arrived; rejected; failed.
  status             text NOT NULL CHECK (status IN ('created', 'claimed', 'confirmed', 'rejected', 'failed')),
  amount_paise       bigint NOT NULL,
  gateway            text,
  gateway_order_id   text UNIQUE,
  gateway_payment_id text UNIQUE,
  reference          text,
  note               text,
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at         timestamptz,
  reject_reason      text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_invoice_idx ON payments (invoice_id, created_at DESC);
CREATE INDEX payments_claimed_idx ON payments (created_at) WHERE status = 'claimed';
-- The same bank reference can't be used for two payments (unless one was rejected).
CREATE UNIQUE INDEX payments_reference_idx ON payments (method, upper(reference)) WHERE reference IS NOT NULL AND status <> 'rejected';
