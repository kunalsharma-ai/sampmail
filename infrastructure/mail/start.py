"""Starts SampMail's own mail server: writes the settings, starts Redis, Rspamd, Dovecot and Postfix, and stops the
container when one of them stops, so Docker starts it again.

The API writes the passwords this server needs to LINK/secrets.json. This script writes LINK/status.json, which Super
Admin -> Services shows. The certificate is the one in /certs (NGINX Proxy Manager's folder) that covers MAIL_NAME; it's
checked every 5 minutes, so renewals are picked up. Without one, a self-signed certificate is used and mail apps warn.
"""
import glob, hashlib, json, os, re, shutil, signal, subprocess, sys, time
from datetime import datetime, timezone

import jinja2

LINK, CERTS, TLS, ROLES = "/var/lib/sampmail/mail-link", "/certs", "/etc/sampmail/tls", "/opt/sampmail/roles"
NAME = os.environ["MAIL_NAME"].strip().lower()
SERVER_NAME = os.environ.get("SERVER_NAME", NAME).strip().lower()
API_URL = os.environ.get("API_URL", "http://samp-email-api:4000")


def log(text):
    print(f"sampmail: {text}", flush=True)


def run(*cmd, **kw):
    r = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if r.returncode:
        log(f"{' '.join(cmd[:3])} failed: {(r.stderr or r.stdout).strip()[-1000:]}")
        r.check_returncode()
    return r.stdout


def write(path, text, mode=0o644, group=None):
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, mode)
    if group:
        shutil.chown(path, "root", group)


def secrets():
    """The API creates these on its first start."""
    path = f"{LINK}/secrets.json"
    for n in range(600):
        try:
            with open(path) as f:
                return json.load(f)
        except (FileNotFoundError, json.JSONDecodeError):
            if n % 30 == 0:
                log("waiting for the API to write the mail server's passwords")
            time.sleep(2)
    sys.exit("sampmail: the API never wrote the mail server's passwords")


# ---- certificate ----
def names_of(cert):
    text = run("openssl", "x509", "-in", cert, "-noout", "-ext", "subjectAltName")
    return [n.lower() for n in re.findall(r"DNS:([^,\s]+)", text)]


def covers(names, host):
    return any(n == host or (n.startswith("*.") and "." in host and n[2:] == host.split(".", 1)[1]) for n in names)


def expiry(cert):
    end = run("openssl", "x509", "-in", cert, "-noout", "-enddate").split("=", 1)[1].strip()
    return datetime.strptime(end, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)


def find_certificate():
    """The certificate in /certs for this server's name that lasts longest, and its key."""
    best = None
    for root, _, files in os.walk(CERTS, followlinks=True):
        if "fullchain.pem" not in files or "privkey.pem" not in files:
            continue
        cert, key = f"{root}/fullchain.pem", f"{root}/privkey.pem"
        try:
            if not covers(names_of(cert), NAME) or expiry(cert) < datetime.now(timezone.utc):
                continue
            if run("openssl", "x509", "-in", cert, "-noout", "-pubkey") != run("openssl", "pkey", "-in", key, "-pubout"):
                continue
            if not best or expiry(cert) > best[2]:
                best = (cert, key, expiry(cert))
        except (subprocess.CalledProcessError, OSError, ValueError):
            continue
    return best


def install_certificate():
    """Puts the certificate in place. Returns whether it changed."""
    found = find_certificate()
    cert, key = f"{TLS}/cert.pem", f"{TLS}/key.pem"
    before = hashlib.sha256(open(cert, "rb").read()).hexdigest() if os.path.exists(cert) else None
    if found:
        shutil.copyfile(found[0], cert)
        shutil.copyfile(found[1], key)
    elif before is None or NAME not in names_of(cert) or expiry(cert) < datetime.now(timezone.utc):
        run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "825", "-subj", f"/CN={NAME[:64]}",
            "-addext", f"subjectAltName=DNS:{NAME}", "-keyout", key, "-out", cert)
    os.chmod(key, 0o600)
    status = {"name": NAME, "certificate": "found" if found else "self-signed", "expires": expiry(cert).isoformat(), "checkedAt": datetime.now(timezone.utc).isoformat()}
    write(f"{LINK}/status.json.new", json.dumps(status))
    os.replace(f"{LINK}/status.json.new", f"{LINK}/status.json")
    changed = before != hashlib.sha256(open(cert, "rb").read()).hexdigest()
    if changed:
        log(f"certificate: {found[0]}, valid until {found[2]:%d %b %Y}" if found
            else f"no certificate for {NAME} in MAIL_CERTS_DIR, so mail apps will warn about a self-signed one")
    return changed


# ---- settings ----
def configure(s):
    env = jinja2.Environment(undefined=jinja2.StrictUndefined, keep_trailing_newline=True, trim_blocks=True)
    env.filters["regex_escape"] = re.escape
    relay_host, relay_port = os.environ["RELAY_HOST"], os.environ["RELAY_PORT"]
    v = {
        "sampmail_hostname": SERVER_NAME, "sampmail_bounce_domain": os.environ.get("BOUNCE_DOMAIN", ""), "sampmail_api_networks": [],
        "sampmail_db": {"host": "samp-email-postgres", "port": 5432, "name": "sampmail_core", "user": s["dbUser"], "password": s["dbPassword"]},
        "sampmail_relay_port": "127.0.0.1:2525", "message_size_limit_mb": 40, "ip_pools": [], "rspamd_milter": "inet:127.0.0.1:11332",
        # Outgoing mail goes through the relay, which looks after other domains' TLS policies.
        "mta_sts_outbound": False, "pop3_enabled": False, "threat_protection": True, "clamav_enabled": False,
        "rspamd_reject_score": 15, "rspamd_add_header_score": 6, "rspamd_greylist_score": 4,
    }

    def render(role, name, **extra):
        with open(f"{ROLES}/{role}/templates/{name}.j2") as f:
            return env.from_string(f.read()).render(**v, **extra)

    # The pipes to the API, and threat protection.
    link = f"SAMPMAIL_API_URL={API_URL}\nSAMPMAIL_RELAY_TOKEN={s['relayToken']}\n"
    write("/etc/sampmail/relay.env", link, 0o640, "sampmail")
    write("/etc/sampmail/scan.env", link, 0o640, "vmail")

    # Postfix
    for name, query in {
        "domains": "SELECT domain FROM mail_domains WHERE domain = '%s'",
        "mailboxes": "SELECT maildir FROM mail_users WHERE username = '%s'",
        "aliases": "SELECT destinations FROM mail_alias_map WHERE address = '%s'",
        "sender-logins": "SELECT login FROM mail_sender_logins WHERE address = '%s'",
        "shared": "SELECT 'shared' FROM mail_shared_inboxes WHERE address = '%s'",
        "shared-transport": "SELECT 'sampmail-shared:' FROM mail_shared_inboxes WHERE address = '%s'",
    }.items():
        write(f"/etc/postfix/pgsql/{name}.cf", render("postfix", "pgsql.cf", item={"query": query}), 0o640, "postfix")
    for name in ["main.cf", "master.cf", "transport", "pool_header_checks.pcre", "strip_internal_headers.pcre"]:
        write(f"/etc/postfix/{name}", render("postfix", name))
    run("postmap", "/etc/postfix/transport")
    write("/etc/postfix/relay-password", f"[{relay_host}]:{relay_port} {os.environ['RELAY_USER']}:{os.environ['RELAY_PASS']}\n", 0o600)
    run("postmap", "/etc/postfix/relay-password")
    subnet = own_networks()
    run("postconf", "-e",
        "maillog_file = /dev/stdout",
        # Mail for other servers leaves through the relay, signed in and with a checked certificate.
        f"relayhost = [{relay_host}]:{relay_port}", "smtp_sasl_auth_enable = yes", "smtp_sasl_password_maps = hash:/etc/postfix/relay-password",
        "smtp_sasl_security_options = noanonymous", "smtp_sasl_tls_security_options = noanonymous",
        "smtp_tls_security_level = secure", "smtp_tls_secure_cert_match = nexthop", f"smtp_tls_wrappermode = {'yes' if relay_port == '465' else 'no'}",
        "smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt", "smtp_tls_CApath =",
        # Docker's DNS knows the names of the other containers.
        "smtp_host_lookup = native, dns",
        # Guessing passwords is slowed down per address; webmail comes from the API, which has its own limits.
        "smtpd_client_auth_rate_limit = 20", f"smtpd_client_event_limit_exceptions = 127.0.0.0/8 {' '.join(subnet)}")
    # Postfix's own sendmail needs rights this container doesn't give, and nothing here uses it.
    run("postconf", "-MX", "pickup/unix")

    # Dovecot
    os.makedirs("/etc/dovecot/conf.d", exist_ok=True)
    auth = "/etc/dovecot/conf.d/10-auth.conf"
    with open(auth) as f:
        write(auth, re.sub(r"(?m)^!include auth-system", "#!include auth-system", f.read()))
    master = run("openssl", "passwd", "-6", "-stdin", input=s["masterPassword"]).strip()
    write("/etc/dovecot/master-users", f"{s['masterUser']}:{{SHA512-CRYPT}}{master}::::::allow_nets={','.join(subnet)}\n", 0o640, "dovecot")
    write("/etc/dovecot/global-acl", '"Legal Hold" owner lr\n')
    sql = render("dovecot", "sql.conf.ext")
    sql = sql.replace("maildir AS mail,", "maildir AS mail, '/var/vmail/home/' || maildir AS home,").replace("quota_rule FROM", "quota_rule, lazy_expunge FROM")
    write("/etc/dovecot/sampmail-sql.conf.ext", sql, 0o640, "dovecot")
    # The master user has to be looked up before the mailboxes.
    conf = f"auth_master_user_separator = *\npassdb {{\n  driver = passwd-file\n  args = /etc/dovecot/master-users\n  master = yes\n}}\n" + render("dovecot", "local.conf")
    write("/etc/dovecot/local.conf", conf + f"""
# For the Compose setup: mail rules, legal holds and logs.
protocols = imap lmtp sieve
log_path = /dev/stderr
submission_host = 127.0.0.1:10025
login_trusted_networks = {' '.join(subnet)}
mail_plugins = $mail_plugins acl lazy_expunge
protocol imap {{
  mail_plugins = $mail_plugins acl lazy_expunge imap_acl
}}
plugin {{
  acl = vfile:/etc/dovecot/global-acl
  acl_user = %u
  lazy_expunge_only_last_instance = yes
  sieve = file:~/sieve;active=~/.dovecot.sieve
  sieve_vacation_dont_check_recipient = no
}}
service managesieve-login {{
  inet_listener sieve {{
    port = 4190
  }}
}}
""")
    run("sievec", "-P", "sieve_extprograms", "-x", "+vnd.dovecot.filter", "/etc/dovecot/sieve/sampmail-scan.sieve")
    # Automatic replies and forwarded mail from Dovecot.
    with open("/etc/postfix/master.cf", "a") as f:
        f.write("""
127.0.0.1:10025 inet n - n - - smtpd
  -o syslog_name=postfix/replies
  -o smtpd_client_restrictions=permit_mynetworks,reject
  -o smtpd_helo_restrictions=
  -o smtpd_sender_restrictions=
  -o smtpd_recipient_restrictions=permit_mynetworks,reject
  -o smtpd_relay_restrictions=permit_mynetworks,reject
""")

    # Rspamd
    for name in ["worker-proxy.inc", "worker-controller.inc", "redis.conf", "actions.conf", "milter_headers.conf", "dkim_signing.conf", "arc.conf", "antivirus.conf", "options.inc"]:
        text = render("rspamd", name)
        # Automatic replies come from this machine and need a signature too.
        write(f"/etc/rspamd/local.d/{name}", text.replace("sign_local = false;", "sign_local = true;") if name == "dkim_signing.conf" else text)
    write("/etc/rspamd/local.d/logging.inc", 'type = "console";\nlevel = "warning";\n')
    os.makedirs("/var/lib/rspamd/dkim", exist_ok=True)
    shutil.chown("/var/lib/rspamd", "_rspamd", "_rspamd")
    shutil.chown("/var/lib/rspamd/dkim", "_rspamd", "_rspamd")
    if not os.path.exists("/etc/rspamd/dkim_selectors.map"):
        write("/etc/rspamd/dkim_selectors.map", "")

    # Folders that may be new, empty mounts.
    os.makedirs("/var/vmail/home", exist_ok=True)
    for path in ["/var/vmail", "/var/vmail/home"]:
        shutil.chown(path, "vmail", "vmail")
        os.chmod(path, 0o750)
    shutil.chown("/var/lib/redis", "redis", "redis")
    run("postfix", "set-permissions", "create-missing")
    run("doveconf", "-n")
    run("postfix", "check")
    run("rspamadm", "configtest")


def own_networks():
    """The Docker network this container shares with the API."""
    out = []
    with open("/proc/net/route") as f:
        for line in f.readlines()[1:]:
            _, dest, _, _, _, _, _, mask = line.split()[:8]
            if dest == "00000000":
                continue
            ip = ".".join(str(b) for b in bytes.fromhex(dest)[::-1])
            out.append(f"{ip}/{bin(int(mask, 16)).count('1')}")
    return out


# ---- running ----
def start(name, *cmd):
    log(f"starting {name}")
    return name, subprocess.Popen(cmd)


def sync_keys():
    """Fetches the DKIM keys of new domains. The script leaves everything as it is when the API can't be reached."""
    r = subprocess.run(["/usr/local/bin/sampmail-dkim-sync"], capture_output=True, text=True)
    if r.returncode:
        log(r.stderr.strip())
    elif "(updated)" in r.stdout:
        log(r.stdout.strip())
        return True
    return False


def main():
    s = secrets()
    install_certificate()
    configure(s)
    # Nothing that talks to the internet inherits the relay password.
    for k in ["RELAY_USER", "RELAY_PASS"]:
        os.environ.pop(k, None)
    sync_keys()
    for pid in glob.glob("/var/spool/postfix/pid/*.pid") + ["/run/dovecot/master.pid"]:
        if os.path.exists(pid):
            os.remove(pid)
    running = [
        start("Redis", "setpriv", "--reuid=redis", "--regid=redis", "--clear-groups", "redis-server", "--bind", "127.0.0.1", "--dir", "/var/lib/redis", "--save", "300 10", "--loglevel", "warning"),
        start("Rspamd", "rspamd", "-f", "-u", "_rspamd", "-g", "_rspamd"),
        start("Dovecot", "dovecot", "-F"),
        start("Postfix", "postfix", "start-fg"),
    ]
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(True))
    signal.signal(signal.SIGINT, lambda *_: stopping.append(True))
    log(f"ready as {NAME}")
    next_keys, next_cert = time.monotonic() + 30, time.monotonic() + 300
    failed = None
    while not stopping:
        for name, p in running:
            if p.poll() is not None:
                failed = f"{name} stopped (exit {p.returncode})"
        if failed:
            log(failed)
            break
        now = time.monotonic()
        if now >= next_keys:
            if sync_keys():
                running[1][1].send_signal(signal.SIGHUP)
            next_keys = now + 60
        if now >= next_cert:
            try:
                if install_certificate():
                    run("postfix", "reload")
                    run("doveadm", "reload")
            except (subprocess.CalledProcessError, OSError) as e:
                log(f"couldn't check the certificate: {e}")
            next_cert = now + 300
        time.sleep(1)
    subprocess.run(["postfix", "stop"], capture_output=True)
    for _, p in reversed(running):
        if p.poll() is None:
            p.terminate()
    for _, p in running:
        try:
            p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
