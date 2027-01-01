"""Checks the running Compose stack as a mail app, a mail provider and a webmail user would (see test.sh).
Runs on the Docker network, in a container of its own: checks.py WEB_HOST STEP
"""
import email, imaplib, json, os, smtplib, ssl, sys, time, urllib.error, urllib.request
from email.message import EmailMessage

HOST, STEP = sys.argv[1], sys.argv[2]
# The name mail apps use: WEB_HOST, unless MAIL_APP_HOST is set.
APP_HOST = os.environ.get("MAIL_APP_HOST") or HOST
DOMAIN, PW = "team.example.com", "anita mailbox passphrase"
ANITA, RAVI = f"anita@{DOMAIN}", f"ravi@{DOMAIN}"
OUTSIDE = "customer@greenfield.test"
# The certificate is checked, as mail apps do.
tls = ssl.create_default_context(cafile="/tls/ca.pem")


def api(method, path, body=None, token=None, webmail=None):
    headers = {"content-type": "application/json", "host": HOST, **({"authorization": f"Bearer {token}"} if token else {}), **({"x-webmail-session": webmail} if webmail else {})}
    req = urllib.request.Request(f"http://samp-email/v1{path}", method=method, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit(f"FAIL {method} {path}: {e.code} {e.read().decode()}")


def ok(what, passed=True, detail=""):
    print(("ok   " if passed else "FAIL ") + what + (f": {detail}" if detail and not passed else ""), flush=True)
    if not passed:
        sys.exit(1)


def message(sender, to, subject, text="Hello"):
    m = EmailMessage()
    m["From"], m["To"], m["Subject"], m["Message-ID"], m["Date"] = sender, to, subject, f"<{time.time_ns()}@{sender.split('@')[1]}>", email.utils.formatdate()
    m.set_content(text)
    return m


def inbox(address, password=PW, user=None):
    c = imaplib.IMAP4_SSL("mail", 993, ssl_context=named())
    c.login(user or address, password)
    return c


def named():
    """Connects to the container by its service name, but checks the certificate for the name mail apps use."""
    class Named(ssl.SSLContext):
        def wrap_socket(self, sock, server_hostname=None, **kw):
            return super().wrap_socket(sock, server_hostname=APP_HOST, **kw)
    c = Named(ssl.PROTOCOL_TLS_CLIENT)
    c.load_verify_locations("/tls/ca.pem")
    return c


def find(address, subject, folder="INBOX", wait=40):
    for _ in range(wait):
        c = inbox(address)
        c.select(folder)
        ids = c.search(None, "SUBJECT", f'"{subject}"')[1][0].split()
        if ids:
            return email.message_from_bytes(c.fetch(ids[-1], "(RFC822)")[1][0][1])
        c.logout()
        time.sleep(1)
    return None


def refused(send, *codes):
    try:
        send()
    except smtplib.SMTPRecipientsRefused as e:
        return list(e.recipients.values())[0][0] in codes
    except smtplib.SMTPResponseException as e:
        return e.smtp_code in codes
    return False


def submit(sender, to, subject, user=ANITA, password=PW, starttls=False):
    c = smtplib.SMTP("mail", 587) if starttls else smtplib.SMTP_SSL("mail", 465, context=named())
    with c:
        if starttls:
            c.starttls(context=named())
        if user:
            c.login(user, password)
        c.send_message(message(sender, to, subject), sender, to)


def deliver(sender, to, subject, text="Hello"):
    with smtplib.SMTP("mail", 25, local_hostname="mx.greenfield.test", timeout=40) as c:
        c.send_message(message(sender, to, subject, text), sender, to)


if STEP == "setup":
    token = api("POST", "/auth/register", {"name": "Owner", "email": "owner@ci.test", "password": "a long pass sentence"})["token"]
    org = api("POST", "/orgs", {"name": "Team"}, token)["id"]
    domain = api("POST", f"/orgs/{org}/domains", {"name": DOMAIN}, token)
    print(json.dumps({"token": token, "org": org, "domain": domain["id"]}))

elif STEP == "mailboxes":
    s = json.loads(sys.argv[3])
    for who in ("anita", "ravi"):
        api("POST", f"/orgs/{s['org']}/mailboxes", {"domainId": s["domain"], "localPart": who, "name": who.title(), "quotaMb": 1024, "password": PW}, s["token"])
    api("POST", f"/orgs/{s['org']}/aliases", {"domainId": s["domain"], "localPart": "sales", "destinations": [ANITA]}, s["token"])

    inbox(ANITA).logout()
    ok("a mailbox made in SampMail signs in over IMAP, with a trusted certificate")
    try:
        inbox(ANITA, "wrong password")
        ok("a wrong password is refused", False)
    except imaplib.IMAP4.error:
        ok("a wrong password is refused")
    shown = api("GET", "/meta")["mailboxes"]
    ok("mail apps are shown SampMail's own server and ports", (shown["imapHost"], shown["imapPort"], shown["smtpHost"], shown["smtpPort"], shown["smtpTls"]) == (APP_HOST, 1993, APP_HOST, 1465, "tls"), shown)

    session = api("POST", "/webmail/login", {"address": ANITA, "password": PW})["token"]
    ok("webmail signs in")
    api("POST", "/webmail/send", {"to": [RAVI], "subject": "From webmail", "text": "Hi Ravi"}, webmail=session)
    got = find(RAVI, "From webmail")
    ok("webmail sends to another mailbox here", got is not None)

    submit(ANITA, RAVI, "From an app 465")
    submit(f"sales@{DOMAIN}", RAVI, "From an app 587", starttls=True)
    ok("mail apps send on 465 and 587, also from an alias", find(RAVI, "From an app 465") is not None and find(RAVI, "From an app 587") is not None)
    ok("nobody can send as someone else", refused(lambda: submit(RAVI, OUTSIDE, "x"), 553))
    ok("nobody can send without signing in", refused(lambda: submit(ANITA, OUTSIDE, "x", user=None), 530, 554))
    submit(ANITA, OUTSIDE, "To a customer")

    # Port 25, as other providers use it.
    deliver(OUTSIDE, f"sales@{DOMAIN}", "From outside")
    got = find(ANITA, "From outside")
    ok("mail from outside reaches the mailbox through its alias", got is not None and got["From"] == OUTSIDE, got)
    deliver("billing@team.example.net", ANITA, "Pay this now")
    got = find(ANITA, "Pay this now")
    ok("threat protection holds mail that copies the company's name", got is not None and "SampMail Security" in got["From"], got)
    ok("an unknown address is refused", refused(lambda: deliver(OUTSIDE, f"nobody@{DOMAIN}", "x"), 550))
    ok("port 25 doesn't pass mail on", refused(lambda: deliver(OUTSIDE, "someone@elsewhere.example.org", "x"), 454, 554))
    ok("spam is refused", refused(lambda: deliver(OUTSIDE, ANITA, "x", "XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X"), 550, 554))
    with smtplib.SMTP("mail", 25, timeout=40) as c:
        c.ehlo("mx.greenfield.test")
        ok("port 25 offers no sign-in", "auth" not in c.esmtp_features)
        c.starttls(context=named())
        c.ehlo("mx.greenfield.test")
        ok("port 25 offers no sign-in after STARTTLS either", "auth" not in c.esmtp_features)

    # Dovecot runs rules and automatic replies.
    api("PUT", "/webmail/settings/vacation", {"enabled": True, "subject": "Away until Monday", "text": "Back soon", "days": 1, "start": None, "end": None}, webmail=session)
    deliver(OUTSIDE, ANITA, "Are you there")
    ok("mail still arrives with an automatic reply on", find(ANITA, "Are you there") is not None)

elif STEP == "relayed":
    sent = [json.loads(x) for x in sys.stdin if x.startswith("{")]
    m = next((x for x in sent if "Subject: To a customer" in x["text"]), None)
    ok("mail to other providers leaves through the relay, signed in", m is not None and m["from"] == ANITA and m["to"] == [OUTSIDE], sent)
    ok("it's signed with the domain's own DKIM key", "DKIM-Signature:" in m["text"] and f"d={DOMAIN}" in m["text"], m["text"][:1500])
    ok("automatic replies leave too, signed", any("Away until Monday" in x["text"] and "DKIM-Signature:" in x["text"] and x["to"] == [OUTSIDE] for x in sent), sent)
    ok("port 25 passed nothing on", not any("elsewhere.example.org" in t for x in sent for t in x["to"]))

elif STEP == "after-restart":
    ok("mail is still there after the containers were made again", find(ANITA, "From outside") is not None)
    k = json.load(sys.stdin)
    inbox(ANITA, k["masterPassword"], f"{ANITA}*{k['masterUser']}").logout()
    ok("background work (snooze, send later, imports) can open a mailbox")
