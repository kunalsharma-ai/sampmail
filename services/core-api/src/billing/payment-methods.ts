import type { Config } from "../config.js";

/** Which ways of paying this server offers, and the details customers need for them. */
export function paymentMethods(config: Config) {
  const s = config.seller;
  const methods: ("online" | "upi" | "bank_transfer")[] = [];
  if (s && config.payments) methods.push("online");
  if (s?.upiId) methods.push("upi");
  if (s?.bankDetails) methods.push("bank_transfer");
  return {
    methods,
    online: s && config.payments ? { gateway: config.payments.gateway } : null,
    upi: s?.upiId ? { vpa: s.upiId, payee: s.legalName } : null,
    bank: s ? { payee: s.legalName, email: s.email, details: s.bankDetails ?? null } : null,
  };
}
