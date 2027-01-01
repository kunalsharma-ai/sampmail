import type { MailHosts } from "./api";

/**
 * An Outlook profile file (.prf) that adds one mailbox to classic Outlook for Windows (2010 and later, including
 * Microsoft 365). Opening it imports the account; Outlook then asks for the mailbox password once. A .prf can't hold a
 * password. The new Outlook, Outlook for Mac and the phone apps don't read .prf files.
 */
export interface MailAccount extends MailHosts { address: string; name: string }

export const outlookFileName = (address: string) => `outlook-${address.replace(/[^A-Za-z0-9@._-]/g, "_")}.prf`;

// Every value is written on one line, so a name can't add settings of its own. The file is read in the PC's own code
// page, so a name with other letters would arrive garbled: the address is shown instead, and Outlook can change it later.
const line = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
const plain = (s: string) => /^[\x20-\x7e]+$/.test(s);

export function outlookProfile(a: MailAccount): string {
  const address = line(a.address), name = line(a.name);
  return [
    ";SampMail: adds this mailbox to classic Outlook for Windows. It contains no password.",
    "",
    "[General]",
    "Custom=1",
    "ProfileName=SampMail",
    "DefaultProfile=Yes",
    // Add to the person's own profile when they have one, and make one when they don't. Never replace it.
    "OverwriteProfile=Append",
    "ModifyDefaultProfileIfPresent=TRUE",
    "",
    "[Service List]",
    "",
    "[Internet Account List]",
    "Account1=IMAP_I_Mail",
    "",
    "[Account1]",
    "UniqueService=No",
    `AccountName=${address}`,
    `DisplayName=${plain(name) ? name : address}`,
    `EmailAddress=${address}`,
    `IMAPServer=${line(a.imapHost)}`,
    `IMAPUserName=${address}`,
    `IMAPPort=${a.imapPort}`,
    "IMAPUseSSL=1",
    "IMAPUseSPA=0",
    `SMTPServer=${line(a.smtpHost)}`,
    `SMTPPort=${a.smtpPort}`,
    `SMTPSecureConnection=${a.smtpTls === "tls" ? 1 : 2}`, // 1: TLS from the start, 2: STARTTLS
    "SMTPUseAuth=1",
    "SMTPAuthMethod=0", // the same user name and password as incoming mail
    "SMTPUseSPA=0",
    "ConnectionType=0",
    "ServerTimeOut=60",
    "",
    ";Outlook's own names for the settings above. Don't change these.",
    "[IMAP_I_Mail]",
    "AccountType=IMAP",
    "AccountName=PT_UNICODE,0x0002",
    "DisplayName=PT_UNICODE,0x000B",
    "EmailAddress=PT_UNICODE,0x000C",
    "IMAPServer=PT_UNICODE,0x0100",
    "IMAPUserName=PT_UNICODE,0x0101",
    "IMAPUseSPA=PT_LONG,0x0108",
    "Organization=PT_UNICODE,0x0107",
    "ReplyEmailAddress=PT_UNICODE,0x0103",
    "IMAPPort=PT_LONG,0x0104",
    "IMAPUseSSL=PT_LONG,0x0105",
    "SMTPServer=PT_UNICODE,0x0200",
    "SMTPUseAuth=PT_LONG,0x0203",
    "SMTPAuthMethod=PT_LONG,0x0208",
    "SMTPUserName=PT_UNICODE,0x0204",
    "SMTPUseSPA=PT_LONG,0x0207",
    "ConnectionType=PT_LONG,0x000F",
    "ConnectionOID=PT_UNICODE,0x0010",
    "SMTPPort=PT_LONG,0x0201",
    "SMTPSecureConnection=PT_LONG,0x020A",
    "ServerTimeOut=PT_LONG,0x0209",
    "CheckNewImap=PT_LONG,0x1100",
    "RootFolder=PT_UNICODE,0x1101",
    "",
  ].join("\r\n");
}
