#!/usr/bin/env python3
"""Checks that a mail server's port 25 can't be used to sign in or to relay. Sends no mail: it stops before the message.

    python3 check-port25.py HOST ADDRESS_THAT_EXISTS [PORT]

Run it from another machine if you can; many home connections block outgoing port 25.
"""
import smtplib, ssl, sys

if len(sys.argv) < 3: sys.exit(__doc__)
host, real, port = sys.argv[1], sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 25
domain, bad = real.split("@")[1], 0

def report(ok, text):
    global bad
    bad += not ok
    print("OK  " if ok else "FAIL", text)

def connect(tls):
    c = smtplib.SMTP(host, port, local_hostname="port25-check.example.com", timeout=20)
    c.ehlo()
    if tls:
        ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
        c.starttls(context=ctx); c.ehlo()
    return c

def recipient(c, sender, rcpt):
    c.docmd("RSET")
    code, text = c.mail(sender)
    if code < 400: code, text = c.docmd("RCPT", f"TO:<{rcpt}>")
    return code, text.decode(errors="replace")[:60]

def check():
    c = connect(False)
    has_tls = c.has_extn("starttls"); c.close()
    report(has_tls, "encryption (STARTTLS) is offered")
    for tls in ([False, True] if has_tls else [False]):
        how = "encrypted" if tls else "unencrypted"
        c = connect(tls)
        offered = c.has_extn("auth")
        for sender in ("someone@gmail.com", real, ""):
            code, text = recipient(c, sender, "relay-test@example.org")
            report(code >= 500, f"{how}: relaying from <{sender}> to another domain is refused ({code} {text})")
        c.docmd("RSET"); code = c.docmd("AUTH", "PLAIN")[0]; c.close()
        report(not offered and code >= 500, f"{how}: signing in isn't possible (AUTH answered {code})")
    c = connect(has_tls)
    code, text = recipient(c, "someone@gmail.com", f"no-such-person-4821@{domain}")
    report(code >= 500, f"an address that doesn't exist is refused ({code} {text})")
    code, text = recipient(c, "someone@gmail.com", real)
    print("OK  " if code < 300 else "NOTE", f"mail for {real} is {'accepted' if code < 300 else 'not accepted yet'} ({code} {text})")
    c.close()

print(f"Checking {host} port {port}. This takes up to a minute.")
try: check()
except (OSError, smtplib.SMTPException) as e:
    sys.exit(f"\nNot finished: {host} port {port} stopped answering ({e}). " + (f"{bad} check(s) had already failed." if bad else "This doesn't show that it's safe."))
print("\nSafe: no sign-in and no relaying on port 25." if not bad else f"\n{bad} check(s) failed. Close port 25 until they're fixed.")
sys.exit(1 if bad else 0)
