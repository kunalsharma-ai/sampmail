# Managed by SampMail. Runs before every mailbox's own rules (sieve_before).
require ["vnd.dovecot.filter", "envelope", "variables"];
if envelope :matches "to" "*" { set "rcpt" "${1}"; }
filter "sampmail-scan" "${rcpt}";
