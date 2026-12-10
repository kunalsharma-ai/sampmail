"""SampMail Core client for Sampledge products written in Python. Standard library only, Python 3.8+.

    from sampmail import SampMail
    mail = SampMail(os.environ["SAMPMAIL_API_URL"], os.environ["SAMPMAIL_API_KEY"])
    mail.send("anita@example.com", template="verify-email", vars={"name": "Anita", "code": "482913", "minutes": "10"})

Command line (handy for checking a key):
    SAMPMAIL_API_URL=… SAMPMAIL_API_KEY=… python3 sampmail.py anita@example.com verify-email '{"code": "482913", …}'
"""
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.request

__all__ = ["SampMail", "SampMailError", "verify_webhook", "default_idempotency_key"]
__version__ = "1.0.0"


class SampMailError(Exception):
    def __init__(self, status, code, message, fields=None):
        super().__init__(message)
        self.status, self.code, self.message, self.fields = status, code, message, fields or []

    @property
    def can_fall_back(self):
        """True when the product should use its old email route: SampMail unreachable, a server error, a paused module or a limit."""
        return self.status == 0 or self.status >= 500 or self.status == 429


def default_idempotency_key(to, template=None, content=None, vars=None):
    """Same recipient, template and variables give the same key, so a double submit doesn't send twice."""
    v = {k: str(vars[k]) for k in sorted(vars or {})}
    raw = json.dumps([to.lower(), template, content, v], separators=(",", ":"), ensure_ascii=False)
    return "auto-" + hashlib.sha256(raw.encode()).hexdigest()[:40]


class SampMail:
    def __init__(self, api_url, api_key, timeout=8.0, retries=2):
        if not api_url:
            raise ValueError("SampMail: api_url is required.")
        if not (api_key or "").startswith("smk_"):
            raise ValueError("SampMail: api_key must be a module API key (smk_…).")
        base = api_url.rstrip("/")
        self.base = (base[:-3] if base.endswith("/v1") else base) + "/v1"
        self.key, self.timeout, self.retries = api_key, timeout, retries

    def _request(self, method, path, body=None):
        last = None
        for attempt in range(self.retries + 1):
            if attempt:
                time.sleep(0.25 * 2 ** (attempt - 1))
            req = urllib.request.Request(self.base + path, method=method, data=json.dumps(body).encode() if body is not None else None)
            req.add_header("authorization", "Bearer " + self.key)
            req.add_header("user-agent", "sampmail-python/" + __version__)
            if body is not None:
                req.add_header("content-type", "application/json")
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as res:
                    text = res.read().decode()
                    return json.loads(text) if text else None
            except urllib.error.HTTPError as e:
                text = e.read().decode(errors="replace")
                try:
                    data = json.loads(text)
                except ValueError:
                    data = {}
                last = SampMailError(e.code, data.get("error", "http_%d" % e.code), data.get("message", "SampMail answered %d." % e.code), data.get("fields"))
                if e.code < 500 or last.code == "module_paused":
                    break
            except (urllib.error.URLError, OSError) as e:
                last = SampMailError(0, "unreachable", "SampMail couldn't be reached: %s" % e)
        raise last

    def send(self, to, template=None, content=None, vars=None, idempotency_key=None, expires_in=None, unsubscribe_url=None):
        """Queues one email. Pass template= (a stored template) or content={"subject", "html", optional "text"}."""
        if bool(template) == bool(content):
            raise ValueError("SampMail: pass either template or content.")
        body = {"to": to, "vars": {k: str(v) for k, v in (vars or {}).items()},
                "idempotency_key": idempotency_key or default_idempotency_key(to, template, content, vars)}
        if template:
            body["template"] = template
        else:
            body["content"] = content
        if expires_in:
            body["expires_in"] = expires_in
        if unsubscribe_url:
            body["unsubscribe_url"] = unsubscribe_url
        return self._request("POST", "/send", body)

    def status(self, message_id):
        return self._request("GET", "/messages/" + urllib.request.quote(message_id, safe=""))

    def send_or_fall_back(self, fallback, **kwargs):
        """Sends through SampMail, or calls fallback(error) when SampMail can't take the message. Returns (via, result)."""
        try:
            return "sampmail", self.send(**kwargs)
        except SampMailError as e:
            if e.can_fall_back:
                return "fallback", fallback(e)
            raise


def verify_webhook(secret, raw_body, signature_header, tolerance=300, now=None):
    """Checks the SampMail-Signature header against the raw request body (bytes or str) and returns the event dict."""
    parts = dict(p.strip().split("=", 1) for p in (signature_header or "").split(",") if "=" in p)
    try:
        t = int(parts.get("t", ""))
    except ValueError:
        raise ValueError("SampMail webhook: missing or malformed SampMail-Signature header.")
    v1 = parts.get("v1", "")
    if len(v1) != 64:
        raise ValueError("SampMail webhook: missing or malformed SampMail-Signature header.")
    if abs((now if now is not None else time.time()) - t) > tolerance:
        raise ValueError("SampMail webhook: signature is too old (or the clock is wrong).")
    body = raw_body if isinstance(raw_body, bytes) else raw_body.encode()
    want = hmac.new(secret.encode(), str(t).encode() + b"." + body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(want, v1):
        raise ValueError("SampMail webhook: signature doesn't match.")
    return json.loads(body)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("Usage: sampmail.py <to> <template> [vars-json]")
    m = SampMail(os.environ.get("SAMPMAIL_API_URL", ""), os.environ.get("SAMPMAIL_API_KEY", ""))
    try:
        sent = m.send(sys.argv[1], template=sys.argv[2], vars=json.loads(sys.argv[3] if len(sys.argv) > 3 else "{}"))
        info = m.status(sent["id"])
        print(json.dumps({"id": sent["id"], "status": info["status"], "duplicate": sent["duplicate"]}))
    except SampMailError as e:
        print(json.dumps({"error": e.code, "status": e.status, "message": e.message, "canFallBack": e.can_fall_back}))
        sys.exit(1)
