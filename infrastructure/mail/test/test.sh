#!/bin/bash
# Tests SampMail's own mail server in the running Compose stack, with a stand-in for Stalwart.
#   infrastructure/mail/test/test.sh prepare   before the stack starts: certificates in $TEST_TLS and $MAIL_CERTS_DIR
#   infrastructure/mail/test/test.sh           once it runs
# Needs COMPOSE_FILE=docker-compose.yml:infrastructure/mail/test/override.yml, TEST_TLS, and a filled-in .env.
set -euo pipefail
cd "$(dirname "$0")/../../.."
value() { grep "^$1=" .env | cut -d= -f2-; }
WEB=$(value WEB_HOST)

if [ "${1:-}" = prepare ]; then
  mkdir -p "$TEST_TLS" "$MAIL_CERTS_DIR/live/npm-1" "$MAIL_CERTS_DIR/live/npm-2"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=Test CA" -keyout "$TEST_TLS/ca.key" -out "$TEST_TLS/ca.pem" 2>/dev/null
  cert() { # cert <name> <certificate> <key>
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$1" -keyout "$3" -out "$TEST_TLS/csr" 2>/dev/null
    openssl x509 -req -in "$TEST_TLS/csr" -CA "$TEST_TLS/ca.pem" -CAkey "$TEST_TLS/ca.key" -CAcreateserial -days 20 -extfile <(echo "subjectAltName=DNS:$1") -out "$2" 2>/dev/null
  }
  cert "$(value MAIL_HOST)" "$TEST_TLS/relay.pem" "$TEST_TLS/relay.key"
  # As NGINX Proxy Manager keeps them: one folder per certificate, most of them for other sites.
  cert other.example.com "$MAIL_CERTS_DIR/live/npm-1/fullchain.pem" "$MAIL_CERTS_DIR/live/npm-1/privkey.pem"
  cert "*.${WEB#*.}" "$MAIL_CERTS_DIR/live/npm-2/fullchain.pem" "$MAIL_CERTS_DIR/live/npm-2/privkey.pem"
  chmod -R a+rX "$TEST_TLS" "$MAIL_CERTS_DIR"
  exit
fi

checks() { docker run --rm -i -e MAIL_APP_HOST --network samp-email -v "$PWD/infrastructure/mail/test:/test:ro" -v "$TEST_TLS:/tls:ro" registry.sampledge.com/samp-mail/mail:1.0.0 python3 /test/checks.py "$WEB" "$@"; }
IDS=$(checks setup)
docker compose exec -T postgres psql -qU sampmail -d sampmail_core -c "UPDATE domains SET verified_at = now() WHERE name = 'team.example.com'"
for _ in $(seq 90); do docker compose exec -T mail grep -q "^team.example.com " /etc/rspamd/dkim_selectors.map && break; sleep 1; done
checks mailboxes "$IDS"
sleep 5
docker compose logs --no-log-prefix relay | checks relayed
# What the mail server may read in the database: the mail views and nothing else.
docker compose exec -T postgres psql -U sampmail -d sampmail_core -Atc "SELECT has_table_privilege('sampmail_mail', 'users', 'SELECT') OR has_table_privilege('sampmail_mail', 'domains', 'SELECT')" | grep -qx f
echo "ok   the mail server can't read other tables"
docker compose up -d --force-recreate --wait --wait-timeout 180 mail >/dev/null 2>&1
docker compose exec -T mail cat /var/lib/sampmail/mail-link/secrets.json | checks after-restart
