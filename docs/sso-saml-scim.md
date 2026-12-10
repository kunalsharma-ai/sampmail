# Single sign-on with SAML 2.0, and provisioning with SCIM 2.0

For the developer running SampMail, and for organisations' IT teams. OpenID Connect sign-in is described in
`services/core-api/README.md`; this page covers SAML and SCIM, which sit on top of the same SSO connection.

## What the server needs

- `PUBLIC_API_URL` set to the API's public https address. Without it the SAML and SCIM sections in Settings explain
  that it's missing and can't be used.
- Nothing else: no extra keys or services. SAML requests and used assertion IDs are stored in PostgreSQL (tables
  `saml_requests`, `saml_seen_assertions`), so any number of API servers can share the work. Old rows are cleared as
  new sign-ins start.
- Load balancer: allow `POST` form bodies up to 1 MB on `/v1/auth/saml/*/acs`, and `PATCH`/`PUT` JSON up to 1 MB on
  `/v1/scim/v2/*`.
- Migration `019_saml_scim.sql` runs with the others (`MIGRATE_ON_START=true` or `npm run migrate`).
- `SSO_ALLOW_HTTP_ISSUERS=true` also lets SAML metadata come from plain http and private addresses. Local testing only.

## SAML set-up (Settings → Single sign-on → SAML 2.0)

SampMail shows three values to copy into the provider:

| SampMail shows | Provider calls it |
| --- | --- |
| Reply URL `…/v1/auth/saml/<org>/acs` | ACS URL, Reply URL, Single sign-on URL |
| Identifier `…/v1/auth/saml/<org>/metadata` | Entity ID, Audience URI, Identifier |
| SampMail metadata (same address) | SP metadata URL, for providers that can import it |

Then the provider's details go into SampMail in one of three ways: its **metadata URL** (read when saved; save again
after the provider changes its certificate), its **metadata XML** pasted in, or **by hand** (entity ID, HTTP-Redirect
sign-in URL, signing certificate as PEM or base64). Metadata must have one IdP, an HTTP-Redirect sign-in address and
at least one signing certificate; all signing certificates in it are trusted, which covers certificate rollover.

Provider notes:

- **Microsoft Entra ID**: Enterprise applications → New → Create your own → SAML. Paste Identifier and Reply URL. Use
  the "App Federation Metadata Url" in SampMail. The default claims (emailaddress, displayname, NameID = UPN) work.
- **Okta**: Applications → Create App Integration → SAML 2.0. Single sign-on URL = Reply URL, Audience URI =
  Identifier, Name ID format EmailAddress, Application username Email. Use "Metadata URL" from the Sign On tab.
- **Google Workspace**: Apps → Web and mobile apps → Add custom SAML app. ACS URL and Entity ID from SampMail,
  Name ID = Basic Information > Primary email. Download the IdP metadata and paste it.
- **ADFS, Keycloak, OneLogin, JumpCloud**: same idea; send the email as NameID or an `email`/`mail` attribute.

Who signs in: the email comes from the `email`/`mail`/emailaddress attribute, else the NameID or UPN when it's an
address. The name comes from displayName/name, else given name + surname. The address must be on one of the
organisation's verified SSO domains, exactly as with OpenID Connect.

### Checks on every answer

An answer is accepted only when all of these hold; otherwise the person is sent back to SampMail with a short reason
and the attempt is written to the audit log (`sso.failed`, with the reason and the validator's message):

1. Signed by one of the saved certificates: the whole Response or its single Assertion. Signature wrapping and
   answers with more than one assertion are refused (node-saml and xml-crypto do the signature checks).
2. Issuer is the saved entity ID; Audience is this organisation's SampMail identifier.
3. It answers a request SampMail made in the last 10 minutes (`InResponseTo`), for this organisation, and that request
   is then used up. Unsolicited (IdP-initiated) answers are refused.
4. The assertion is in date (60 seconds of clock skew) and its ID hasn't been used before.
5. If the provider says no (for example the person isn't assigned to the app), the person sees "your provider didn't
   let you in".

Not supported (yet): encrypted assertions, IdP-initiated sign-in, single logout, and signed AuthnRequests. Providers
don't require any of these by default.

## SCIM provisioning (Settings → Provisioning (SCIM))

Owners and admins make a token (shown once, stored as a SHA-256 hash; up to 5 per organisation) and give the provider:

- Tenant / base URL: `PUBLIC_API_URL/v1/scim/v2`
- Secret token: the `scim_…` token, sent as `Authorization: Bearer …`

Entra ID: Enterprise application → Provisioning → Automatic. Okta: the app's Provisioning tab → SCIM 2.0, "HTTP
Header" authentication, with Push New Users, Push Profile Updates, Push Groups and Deactivate Users.

What the provider can do:

| Provider does | SampMail does |
| --- | --- |
| Create user (`POST /Users`) | Creates the account (no password; they use SSO or a reset link) or links an existing one, and adds them with the default role. The address must be on a verified domain of this organisation. |
| Look up (`GET /Users?filter=userName eq "…"`) | Finds members and provisioned people, so existing members are linked, not duplicated. Filters: `eq` on userName, emails, externalId, id, displayName, active, joined with `and`. |
| Update (`PUT`/`PATCH`) | Name, email (within verified domains), externalId. Other attributes (title, department…) are accepted and ignored. |
| Switch off (`active: false`) | Removes the membership (role remembered), ends every SampMail session, suspends their mailbox in this organisation and its webmail sessions, and refuses SSO for them. |
| Switch on (`active: true`) | Restores the membership with the remembered role (or their groups' role) and the mailbox SampMail suspended. |
| Delete (`DELETE /Users/:id`) | Same as switching off, then forgets the link. The mailbox stays suspended for an admin to keep or delete. |
| Groups (`/Groups`) | Kept with their members. In Settings a group can be given a role: members get the strongest of their groups' roles (admin > developer > billing > member), and the default role again once they're in no group with a role. Roles set by hand stay until a group with a role covers the person. |

Owners are never changed: provisioning can't switch off, delete, re-address or re-role an owner (it answers 400
`mutability`), so a provider mistake can't lock an organisation out. Every change is in the audit log (`scim.*`,
`member.role_changed` with `via: scim`).

Errors use SCIM's error format (`urn:ietf:params:scim:api:messages:2.0:Error`, with `scimType` such as `uniqueness`,
`invalidFilter`, `invalidValue`, `mutability`). Wrong tokens are limited to 30 per network per 15 minutes.

## Feature switches and plans

SAML and SCIM are part of the **Single sign-on** feature. Super Admin → Features → Single sign-on off stops OIDC,
SAML and SCIM at once (passwords work again for SSO-only organisations). On SampMail Cloud, plans without single
sign-on can't open these settings and their SCIM tokens are refused (403).

## Tests

- `services/core-api/test/e2e/saml.test.ts`: set-up, sign-in and every refusal above, against `test/saml-idp.ts`
  (a small SAML provider that signs with xml-crypto; it can also forge, wrap, expire and misdirect answers).
- `services/core-api/test/e2e/scim.test.ts`: Entra- and Okta-style requests, switching off and on, groups and roles,
  owners, other organisations' tokens, revoking, and the platform switch.
- `apps/cloud-web/e2e/live-saml.mjs`: the Settings screens and a real browser sign-in through the test provider.
