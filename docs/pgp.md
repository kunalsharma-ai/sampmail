# PGP in My Email

My Email signs and encrypts mail with **OpenPGP (PGP/MIME, RFC 3156)** as well as S/MIME. Each message uses one or
the other; a person who has both picks per message.

- **Own key**: Mail settings → PGP → *Make a key for me* (Curve25519, OpenPGP v4, readable by GnuPG 2.2+, Thunderbird,
  Proton, Mailvelope), or *Bring my own key* (armored private key + its passphrase). The private key is stored sealed
  with a key derived from the mailbox password (scrypt + AES-256-GCM), like the S/MIME key: background jobs and anyone
  with only the database can't use it, and changing the mailbox password means adding the key again.
- **Other people's keys** arrive from the `Autocrypt` header of mail they send (autocrypt.org level 1), or are pasted
  in by hand. Hand-added keys are never replaced by Autocrypt.
- **Sending**: sign → `multipart/signed; protocol="application/pgp-signature"`; encrypt → `multipart/encrypted`, signed
  inside, encrypted to every recipient and to the sender (so Sent stays readable). Mail carries the sender's Autocrypt
  header unless they turn that off. Signed or encrypted mail can't be scheduled.
- **Reading**: PGP/MIME mail is decrypted and its signature checked against the sender's known key; the message shows a
  PGP badge with the key's fingerprint, or says plainly why it couldn't be checked or opened.

Code: `services/core-api/src/webmail/pgp.ts` (openpgp.js), API under `/v1/webmail/pgp`, migration `044_pgp.sql`.
Tests: `test/unit/pgp.test.ts` (interop with GnuPG both ways), browser test `apps/cloud-web/e2e/live-pgp.mjs`.
Not yet: inline (non-MIME) PGP messages, Web Key Directory lookups, and protected headers (the subject is not encrypted).
