import type { Seller } from "../config.js";
import type { PaymentGateway } from "./gateway.js";

/** Which ways of paying this server offers, and the details customers need for them. UPI is for rupee invoices only. */
export function paymentMethods(s: Seller | null, gateway: PaymentGateway | null, currency = "INR") {
  const methods: ("online" | "upi" | "bank_transfer")[] = [];
  if (s && gateway) methods.push("online");
  const upi = !!s?.upiId && currency === "INR";
  if (upi) methods.push("upi");
  if (s?.bankDetails) methods.push("bank_transfer");
  return {
    methods,
    online: s && gateway ? { gateway: gateway.name } : null,
    upi: upi ? { vpa: s.upiId, payee: s.legalName } : null,
    bank: s ? { payee: s.legalName, email: s.email, details: s.bankDetails ?? null } : null,
  };
}
