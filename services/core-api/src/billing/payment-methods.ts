import type { Config } from "../config.js";

/** Which ways of paying this server offers, and the details customers need for them. UPI is for rupee invoices only. */
export function paymentMethods(config: Config, currency = "INR") {
  const s = config.seller;
  const methods: ("online" | "upi" | "bank_transfer")[] = [];
  if (s && config.payments) methods.push("online");
  const upi = !!s?.upiId && currency === "INR";
  if (upi) methods.push("upi");
  if (s?.bankDetails) methods.push("bank_transfer");
  return {
    methods,
    online: s && config.payments ? { gateway: config.payments.gateway } : null,
    upi: upi ? { vpa: s.upiId, payee: s.legalName } : null,
    bank: s ? { payee: s.legalName, email: s.email, details: s.bankDetails ?? null } : null,
  };
}
