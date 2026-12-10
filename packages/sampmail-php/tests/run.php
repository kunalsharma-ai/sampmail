<?php
// Plain assertions, no framework: php tests/run.php
require __DIR__ . '/../src/SampMail.php';
use SampMail\Client;
use function SampMail\verify_webhook;

$fail = 0;
function check($cond, $what) { global $fail; echo ($cond ? 'ok   ' : 'FAIL ') . $what . "\n"; if (!$cond) $fail++; }

// Same key as the Node and Python clients for the same input.
check(Client::defaultIdempotencyKey('Ánita@x.com', 'verify-email', null, ['z' => 1, 'a' => 'é']) === 'auto-674fbbe9f39858f423eee023ed89045cb9fda3fc', 'idempotency key matches the other clients');
check(Client::defaultIdempotencyKey('a@b.co', 't', null, ['code' => '1']) !== Client::defaultIdempotencyKey('a@b.co', 't', null, ['code' => '2']), 'a new code gives a new key');

$secret = 'whsec_abc'; $body = '{"event":"message.accepted","message_id":"m1"}'; $t = 1800000000;
$sig = "t=$t,v1=" . hash_hmac('sha256', "$t.$body", $secret);
check(verify_webhook($secret, $body, $sig, 300, $t)['event'] === 'message.accepted', 'webhook signature accepted');
foreach ([[$body . ' ', $sig, $t, 'tampered body'], [$body, $sig, $t + 301, 'old signature'], [$body, null, $t, 'missing header']] as [$b, $s, $n, $what]) {
    try { verify_webhook($secret, $b, $s, 300, $n); check(false, "rejects $what"); } catch (\UnexpectedValueException $e) { check(true, "rejects $what"); }
}

try { (new Client('http://127.0.0.1:9', 'smk_test_123', 1.0, 0))->send('a@b.co', ['template' => 't']); check(false, 'unreachable throws'); }
catch (\SampMail\SampMailError $e) { check($e->status === 0 && $e->canFallBack(), 'unreachable server can fall back'); }

$r = (new Client('http://127.0.0.1:9', 'smk_test_123', 1.0, 0))->sendOrFallBack('a@b.co', ['template' => 't'], function () { return 'old-route'; });
check($r['via'] === 'fallback' && $r['result'] === 'old-route', 'sendOrFallBack uses the old route');

exit($fail ? 1 : 0);
