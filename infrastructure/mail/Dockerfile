# SampMail's own mail server for docker-compose.yml: Postfix, Dovecot and Rspamd in one container.
# Build from the repository root: docker build -f infrastructure/mail/Dockerfile -t sampmail-mail .
# The settings come from the same templates as the server wizard's Ansible playbook (infrastructure/ansible).
FROM ubuntu:24.04
RUN apt-get -o Acquire::Retries=5 update && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
    postfix postfix-pgsql postfix-pcre dovecot-imapd dovecot-lmtpd dovecot-pgsql dovecot-sieve dovecot-managesieved \
    libsasl2-modules rspamd redis-server ca-certificates curl openssl python3 python3-jinja2 \
  && rm -rf /var/lib/apt/lists/* /etc/dovecot/private /etc/dovecot/conf.d/auth-system.conf.ext \
  && useradd --system --home-dir /var/vmail --shell /usr/sbin/nologin vmail \
  && useradd --system --no-create-home --shell /usr/sbin/nologin sampmail \
  && mkdir -p /etc/sampmail/tls /etc/postfix/pgsql /etc/dovecot/sieve /usr/local/lib/sampmail/sieve-filter /opt/sampmail
COPY infrastructure/ansible/roles /opt/sampmail/roles
COPY infrastructure/mail/start.py infrastructure/mail/healthcheck.py /opt/sampmail/
RUN cd /opt/sampmail/roles \
  && install -m 0755 sampmail_hooks/files/sampmail-shared sampmail_hooks/files/sampmail-inbound sampmail_hooks/files/sampmail-dkim-sync /usr/local/bin/ \
  && install -m 0755 dovecot/files/sampmail-scan /usr/local/lib/sampmail/sieve-filter/sampmail-scan \
  && install -m 0644 dovecot/files/sampmail-scan.sieve /etc/dovecot/sieve/ \
  && sed -i '/^ssl_\(cert\|key\) /d' /etc/dovecot/conf.d/10-ssl.conf \
  && sed -i '/^$manpage_directory/d' /etc/postfix/postfix-files /etc/postfix/postfix-files.d/*
# 25 receiving, 465 and 587 sending, 993 IMAP, 4190 mail rules (used by the API only)
EXPOSE 25 465 587 993 4190
VOLUME ["/var/vmail", "/var/spool/postfix"]
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s CMD ["python3", "/opt/sampmail/healthcheck.py"]
CMD ["python3", "-u", "/opt/sampmail/start.py"]
