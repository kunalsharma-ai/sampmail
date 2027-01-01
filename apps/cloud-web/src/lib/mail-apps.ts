/** Setup for mail apps other than Outlook (see outlook.ts). None of these carry a password: each app asks for it once. */
import type { MailAccount } from "./outlook";

// Characters XML can't hold at all are dropped, then the special ones are escaped.
const esc = (s: string) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Not crypto.randomUUID: that is missing when SampMail is opened without HTTPS.
function uuid() {
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join("-").toUpperCase();
}

export const appleFileName = (address: string) => `mail-${address.replace(/[^A-Za-z0-9@._-]/g, "_")}.mobileconfig`;

/**
 * An Apple configuration profile with one Mail account (payload com.apple.mail.managed) for iPhone, iPad and Mac.
 * The identifier is the same each time for an address, so installing a newer file replaces the older one.
 */
export function appleProfile(a: MailAccount): string {
  const id = `com.sampmail.mail.${a.address.toLowerCase().replace(/[^a-z0-9.-]/g, (c) => `-${c.charCodeAt(0).toString(16)}-`)}`;
  const str = (k: string, v: string) => `<key>${k}</key><string>${esc(v)}</string>`;
  const num = (k: string, v: number) => `<key>${k}</key><integer>${v}</integer>`;
  const yes = (k: string) => `<key>${k}</key><true/>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      ${[
        str("PayloadType", "com.apple.mail.managed"), num("PayloadVersion", 1), str("PayloadIdentifier", `${id}.account`), str("PayloadUUID", uuid()), str("PayloadDisplayName", a.address),
        str("EmailAccountType", "EmailTypeIMAP"), str("EmailAccountDescription", a.address), str("EmailAccountName", a.name || a.address), str("EmailAddress", a.address),
        str("IncomingMailServerAuthentication", "EmailAuthPassword"), str("IncomingMailServerHostName", a.imapHost), num("IncomingMailServerPortNumber", a.imapPort), yes("IncomingMailServerUseSSL"), str("IncomingMailServerUsername", a.address),
        str("OutgoingMailServerAuthentication", "EmailAuthPassword"), str("OutgoingMailServerHostName", a.smtpHost), num("OutgoingMailServerPortNumber", a.smtpPort), yes("OutgoingMailServerUseSSL"), str("OutgoingMailServerUsername", a.address),
        yes("OutgoingPasswordSameAsIncomingPassword"),
      ].join("\n      ")}
    </dict>
  </array>
  ${[
    str("PayloadType", "Configuration"), num("PayloadVersion", 1), str("PayloadIdentifier", id), str("PayloadUUID", uuid()),
    str("PayloadDisplayName", `Email: ${a.address}`), str("PayloadDescription", `Adds ${a.address} to Mail. You type the mailbox password when you install it.`),
  ].join("\n  ")}
</dict>
</plist>
`;
}

/**
 * What Thunderbird for Android reads from a QR code under "Import settings" (its "Export for Mobile" format, version 1:
 * thunderbird-android/feature/migration/qrcode/qr-code-format.md). Security 3 is TLS, 2 is STARTTLS; authentication 1 is a password.
 */
export function thunderbirdQr(a: MailAccount): string {
  return JSON.stringify([1, [1, 1], [0, a.imapHost, a.imapPort, 3, 1, a.address], [[[0, a.smtpHost, a.smtpPort, a.smtpTls === "tls" ? 3 : 2, 1, a.address], [a.address, a.name || a.address]]]]);
}
