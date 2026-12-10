# MTA-STS and TLS reports

**Incoming mail (your customers' domains).** With `MTA_STS_HOST` set, every domain gets three more DNS records in
the app: `_mta-sts.<domain>` TXT (`v=STSv1; id=…`), `mta-sts.<domain>` CNAME → `MTA_STS_HOST`, and, with
`PUBLIC_API_URL` (or `TLSRPT_RUA`), `_smtp._tls.<domain>` TXT (`v=TLSRPTv1; rua=https://…/v1/tls-reports`).
Domain checks show them as warnings until published; they never block verification.

The API serves the policy for any verified domain at `GET /.well-known/mta-sts.txt`, chosen by the `Host` header
(`mta-sts.<domain>`). The policy lists `MAIL_MX_HOSTS`, the domain's mode (`none`, `testing` (default), `enforce`)
and `max_age`. Owners change the mode under Domains → Secure delivery; each change makes a new policy id, which
must be copied into the `_mta-sts` record.

`MTA_STS_HOST` needs HTTPS for every `mta-sts.<customer domain>`. Use a proxy with on-demand certificates that asks
the API first, for example Caddy:

```
{
  on_demand_tls { ask http://core-api.internal:4000/v1/mta-sts/ask }
}
https:// {
  tls { on_demand }
  @sts path /.well-known/mta-sts.txt
  reverse_proxy @sts core-api.internal:4000
  respond 404
}
```

`/v1/mta-sts/ask?domain=mta-sts.<domain>` answers 200 only for verified domains, so nobody can make the proxy request
certificates for other names.

**TLS reports.** Receiving providers (Google, Microsoft…) post daily RFC 8460 reports, JSON or gzip, to
`POST /v1/tls-reports` (public, 5 MB, 300 per hour per IP). Reports for unknown domains are ignored, and a report
sent twice is stored once. The domain page shows secure and failed sessions for 30 days and why the failures
happened.

**Outgoing mail.** The mail server playbook installs `postfix-mta-sts-resolver`, so Postfix uses verified TLS for
domains that publish MTA-STS (`mta_sts_outbound: true`, the default). CI's smoke test checks it against gmail.com's
enforce policy.
