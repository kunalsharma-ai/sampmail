#!/bin/bash
# Checks a mail server that site.yml just set up on this machine (the CI "mail-server" job). Run as root:
#   tests/smoke.sh '<anita mailbox password>'
# Needs swaks. Every check either passes or stops the script with what went wrong.
set -uo pipefail
PW="$1"; D=${SEED_DOMAIN:-ci.sampmail.test}; A="anita@$D"; H=$(hostname -f)
pass() { echo "ok   $1"; }
fail() { echo "FAIL $1"; shift; [ $# -gt 0 ] && echo "$@" | tail -40; exit 1; }
maildir=/var/vmail/$D/anita
count() { find "$maildir"/new "$maildir"/cur -type f 2>/dev/null | wc -l; }
wait_for() { # wait_for <seconds> <command…>
  local t=$1; shift; for _ in $(seq "$t"); do "$@" && return 0; sleep 1; done; return 1; }
more_than() { [ "$(count)" -gt "$1" ]; }
newest() { ls -t "$maildir"/new/* "$maildir"/cur/* 2>/dev/null | head -1; }

# 1. Postfix reads SampMail's database.
[ "$(postmap -q "$D" pgsql:/etc/postfix/pgsql/domains.cf)" = "$D" ] || fail "domain lookup"
postmap -q "$A" pgsql:/etc/postfix/pgsql/mailboxes.cf | grep -q "$D/anita/" || fail "mailbox lookup"
[ "$(postmap -q "sales@$D" pgsql:/etc/postfix/pgsql/aliases.cf)" = "$A" ] || fail "alias lookup"
[ "$(postmap -q "sales@$D" pgsql:/etc/postfix/pgsql/sender-logins.cf)" = "$A" ] || fail "sender login lookup"
[ -z "$(postmap -q "nobody@$D" pgsql:/etc/postfix/pgsql/mailboxes.cf)" ] || fail "unknown address found"
pass "postfix lookups in SampMail's database"

# 2. Dovecot signs the mailbox in with the API's password hash.
doveadm auth test "$A" "$PW" >/dev/null 2>&1 || fail "dovecot auth" "$(doveadm auth test "$A" "$PW" 2>&1)"
doveadm auth test "$A" "wrong password" >/dev/null 2>&1 && fail "dovecot accepted a wrong password"
pass "dovecot sign-in"

# 3. Incoming mail on port 25: mailbox, alias, unknown address, spam and virus.
before=$(count)
out=$(swaks --server 127.0.0.1:25 --from ravi@partner.example --to "$A" --header "Subject: smoke inbound" --body "hello anita" 2>&1) || fail "delivery to mailbox" "$out"
wait_for 30 more_than "$before" || fail "message never reached the maildir" "$(journalctl -u postfix -u dovecot --no-pager -n 40)"
pass "delivery over port 25"
before=$(count)
out=$(swaks --server 127.0.0.1:25 --from ravi@partner.example --to "sales@$D" --header "Subject: smoke alias" 2>&1) || fail "delivery to alias" "$out"
wait_for 30 more_than "$before" || fail "alias message never arrived"
pass "alias delivery"
out=$(swaks --server 127.0.0.1:25 --from ravi@partner.example --to "nobody@$D" 2>&1) && fail "unknown address accepted" "$out"
echo "$out" | grep -q "550" || fail "unknown address not refused with 550" "$out"
pass "unknown address refused"
gtube='XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X'
out=$(swaks --server 127.0.0.1:25 --from spam@partner.example --to "$A" --header "Subject: gtube" --body "$gtube" 2>&1) && fail "GTUBE spam accepted" "$out"
pass "spam refused by Rspamd"
if systemctl is-active --quiet clamav-daemon; then
  eicar='X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'
  out=$(swaks --server 127.0.0.1:25 --from virus@partner.example --to "$A" --header "Subject: eicar" --attach-type application/octet-stream --attach-name eicar.com --attach - <<<"$eicar" 2>&1) && fail "EICAR virus accepted" "$out"
  pass "virus refused by ClamAV"
fi

# 4. IMAPS works and plain IMAP is closed.
out=$(printf 'a1 LOGIN "%s" "%s"\r\na2 SELECT INBOX\r\na3 LOGOUT\r\n' "$A" "$PW" | timeout 15 openssl s_client -quiet -connect 127.0.0.1:993 2>/dev/null)
echo "$out" | grep -q "a1 OK" || fail "IMAPS sign-in" "$out"
echo "$out" | grep -Eq "\* [0-9]+ EXISTS" || fail "IMAPS select" "$out"
timeout 5 bash -c '</dev/tcp/127.0.0.1/143' 2>/dev/null && fail "plain IMAP (143) is open"
pass "IMAPS and no plain IMAP"

# 5. Submission: sign-in required, own addresses only, DKIM-signed by Rspamd.
for port in 587 465; do
  tls=(--tls); [ $port = 465 ] && tls=(--tlsc)
  out=$(swaks --server 127.0.0.1:$port "${tls[@]}" --from "$A" --to "$A" 2>&1) && fail "submission $port without sign-in accepted" "$out"
  out=$(swaks --server 127.0.0.1:$port "${tls[@]}" --auth LOGIN --auth-user "$A" --auth-password "$PW" --from "ceo@$D" --to "$A" 2>&1) && fail "submission $port as someone else accepted" "$out"
  before=$(count)
  out=$(swaks --server 127.0.0.1:$port "${tls[@]}" --auth LOGIN --auth-user "$A" --auth-password "$PW" --from "sales@$D" --to "$A" --header "Subject: smoke submit $port" 2>&1) || fail "submission $port" "$out"
  wait_for 30 more_than "$before" || fail "submitted message never arrived"
  grep -q "^DKIM-Signature:.*d=$D" "$(newest)" || grep -A3 "^DKIM-Signature" "$(newest)" | grep -q "d=$D" || fail "submitted mail not DKIM-signed for $D" "$(head -40 "$(newest)")"
done
pass "submission on 587 and 465 with DKIM"

# 6. Port 25 is not an open relay; the API relay port takes mail from the API's network only and honours pools.
# From the machine's own outside address (127.0.0.0/8 is the trusted local network, as on any mail server).
ext=$(hostname -I | awk '{print $1}')
out=$(swaks --server "$ext:25" --local-interface "$ext" --from ravi@partner.example --to someone@elsewhere.example 2>&1) && fail "open relay on port 25" "$out"
echo "$out" | grep -E "^<~?\*+ +[45][0-9][0-9]" | tail -1
pass "no open relay"
since=$(date '+%Y-%m-%d %H:%M:%S')
out=$(swaks --server 127.0.0.1:2525 -tls --from "noreply@$D" --to ci-pool@sampmail-ci.invalid --header "X-SampMail-Pool: transactional" 2>&1) || fail "API relay refused mail from the API network" "$out"
wait_for 60 bash -c "journalctl --since '$since' --no-pager | grep -q 'pool-transactional'" || fail "pool transport not used" "$(journalctl --since "$since" --no-pager | tail -30)"
postsuper -d ALL >/dev/null 2>&1 || true
pass "API relay port with IP pool"

# 6b. Outgoing mail honours MTA-STS: gmail.com publishes an enforce policy.
systemctl is-active --quiet postfix-mta-sts-resolver || fail "MTA-STS resolver not running"
wait_for 20 bash -c 'postmap -q gmail.com socketmap:inet:127.0.0.1:8461:postfix | grep -q "^secure"' \
  || fail "MTA-STS policy for gmail.com not applied" "$(postmap -q gmail.com socketmap:inet:127.0.0.1:8461:postfix 2>&1)"
pass "outgoing MTA-STS"

# 7. DKIM keys synced from the API.
ls /var/lib/rspamd/dkim/"$D".*.key >/dev/null 2>&1 || fail "no DKIM key synced for $D"
grep -q "^$D " /etc/rspamd/dkim_selectors.map || fail "DKIM selector map missing $D"
/usr/local/bin/sampmail-dkim-sync || fail "dkim sync run"
pass "DKIM keys synced"

# 8. Health script and exporters.
out=$(/usr/local/bin/sampmail-health) || fail "health check" "$out"
echo "$out" | grep -q "postfix ok" || fail "health output" "$out"
for port in 9100 9154; do curl -fsS "http://127.0.0.1:$port/metrics" >/dev/null || fail "exporter on $port"; done
# The alert rules in infrastructure/monitoring use these series.
pm=$(curl -fsS http://127.0.0.1:9154/metrics)
echo "$pm" | grep -q '^postfix_up' || fail "postfix_up missing" "$(echo "$pm" | grep -o '^postfix_[a-z_]*' | sort -u)"
echo "$pm" | grep -q '^postfix_showq_message_age_seconds_count' || fail "postfix queue metrics missing" "$(echo "$pm" | grep -o '^postfix_[a-z_]*' | sort -u)"
pass "health check and exporters"

# 9. Backup, checksum and restore.
out=$(/usr/local/sbin/sampmail-backup) || fail "backup" "$out"
file=$(echo "$out" | sed -n 's/^sampmail-backup: //p')
[ -s "$file" ] && [ -s "$file.sha256" ] || fail "backup files missing"
n=$(count); rm -rf "${maildir:?}"/new/* "${maildir:?}"/cur/*
out=$(/usr/local/sbin/sampmail-restore "$file" 2>&1) || fail "restore" "$out"
[ "$(count)" -eq "$n" ] || fail "restore brought back $(count) of $n messages"
cp "$file" /tmp/tampered.tar.gz && cp "$file.sha256" /tmp/ && sed -i "s#$(basename "$file")#tampered.tar.gz#" "/tmp/$(basename "$file").sha256"
mv "/tmp/$(basename "$file").sha256" /tmp/tampered.tar.gz.sha256; echo x >> /tmp/tampered.tar.gz
/usr/local/sbin/sampmail-restore /tmp/tampered.tar.gz >/dev/null 2>&1 && fail "restore accepted a damaged backup"
curl -fsS http://127.0.0.1:9100/metrics | grep -q '^sampmail_backup_last_success_timestamp_seconds ' || fail "backup time not exported for monitoring"
pass "backup, restore and checksum"
echo "mail server smoke test: all checks passed on $H"
