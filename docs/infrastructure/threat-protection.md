# Threat protection and customer-held keys

## What it does
Every message delivered to a mailbox passes through SampMail's scanner before any of the mailbox's own rules:

- **Identity firewall.** Sender (and Reply-To) domains that imitate the organisation's verified domains or its protected partner domains: letters from other alphabets (punycode homoglyphs), lookalike characters (`rn`/`m`, `0`/`o`), one or two letters off, a different ending (`.co`, `.co.in`), an extra word (`-billing`), or the real domain used as a subdomain. Display names copying a colleague (any mailbox name with first and last name) or a protected person, from an outside address. Mail claiming to be from the organisation's own domain that failed DMARC (read from the `Authentication-Results` header Rspamd adds).
- **Attachment inspection** (`services/core-api/src/security/inspect.ts`). Files are read, never opened or run, in a worker thread with a memory cap and a 20 s limit: programs and scripts, double or hidden extensions, right-to-left name tricks, disguised files (content doesn't match the name), disk images, macro documents (OOXML `vbaProject.bin`, OLE `_VBA_PROJECT`, auto-run macros), remote templates and remote OLE links (Follina), DDE, Equation Editor objects, RTF exploits, PDF JavaScript / Launch / embedded files (inside compressed streams and `#xx` names too), phishing HTML (password forms, HTML smuggling, obfuscated script), SVG with script, password-protected archives, nested archives (3 levels), zip bombs. RAR/7z/CAB are flagged as unchecked.
  This is static inspection, not detonation in a virtual machine. ClamAV (through Rspamd) still rejects known viruses at SMTP time.
- **Actions** per kind: off, warn (subject tag `[Caution: …]`, signed `X-SampMail-Threat` stamp, red banner in webmail with reasons), or hold. Held mail is encrypted with the organisation's data key; the person gets a notice and can ask for release from webmail ("Held for safety"); admins with `threats.manage` look inside (as text, audited), release into the inbox (through the Dovecot master user) or delete. Held mail is removed after the keep time (default 30 days).
- **Lookalike watch.** Daily, a few hundred likely lookalikes of each verified and protected domain are looked up in DNS; ones with MX or A records are listed.

## Mail server set-up
The Ansible `dovecot` role (variable `threat_protection`, default true) installs `dovecot-sieve` and sets:

```
protocol lmtp { mail_plugins = $mail_plugins sieve }
plugin {
  sieve_before = /etc/dovecot/sieve/sampmail-scan.sieve
  sieve_plugins = sieve_extprograms
  sieve_global_extensions = +vnd.dovecot.filter
  sieve_filter_bin_dir = /usr/local/lib/sampmail/sieve-filter
  sieve_filter_exec_timeout = 60s
}
```

The filter program (`roles/dovecot/files/sampmail-scan`) posts the message to `POST /v1/relay/scan?rcpt=<mailbox>` with the relay token (`RELAY_INBOUND_TOKEN`, from `/etc/sampmail/scan.env`, readable by the `vmail` group only) and prints the answer. If the API can't be reached or refuses, the filter fails and Dovecot delivers the original message unchanged: mail is never lost, but it isn't checked either. Watch for `sieve: … filter action: failed` in the Dovecot log. The filter directory and program must not be world-writable (Dovecot refuses them).

Shared inboxes receive mail through the API pipe (`/v1/relay/shared`) and are not scanned yet.

## Customer-held keys
Each organisation has data keys (AES-256-GCM, versioned). They're stored only wrapped: by the server key (`SAMPMAIL_SECRET_KEY`) by default, or by a Transit key in the customer's own **HashiCorp Vault or OpenBao** (Security → Encryption keys). SampMail asks the customer's Vault to unwrap a data key when needed and keeps it in memory for at most 5 minutes. If the customer revokes the token or disables the key, their protected data can't be opened; mail that should be held is then delivered with a warning instead (it can't be stored safely).

Customer's side:

```
vault secrets enable transit
vault write -f transit/keys/sampmail
vault policy write sampmail - <<'P'
path "transit/encrypt/sampmail" { capabilities = ["update"] }
path "transit/decrypt/sampmail" { capabilities = ["update"] }
path "transit/rewrap/sampmail"  { capabilities = ["update"] }
path "transit/keys/sampmail"    { capabilities = ["read"] }
P
vault token create -policy=sampmail -period=720h
```

The key service must be https on a public address (`KEY_SERVICE_ALLOW_PRIVATE=true` lifts this for tests and closed networks). Changing provider re-wraps the existing data keys (no data is re-encrypted). "Start a new key version" adds a data key used for new data and, with Vault, re-wraps older ones with the Transit key's newest version. All changes need `security.manage` and MFA, and are audited.
