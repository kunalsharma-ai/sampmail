<?php
/**
 * SampMail Core client for Sampledge products written in PHP (Laravel or plain PHP). PHP 7.4+, needs ext-curl and ext-json.
 *
 *   $mail = new \SampMail\Client(getenv('SAMPMAIL_API_URL'), getenv('SAMPMAIL_API_KEY'));
 *   $mail->send('anita@example.com', ['template' => 'verify-email', 'vars' => ['name' => 'Anita', 'code' => '482913', 'minutes' => '10']]);
 *
 * Command line (handy for checking a key):
 *   SAMPMAIL_API_URL=… SAMPMAIL_API_KEY=… php src/SampMail.php anita@example.com verify-email '{"code":"482913",…}'
 */
namespace SampMail;

class SampMailError extends \RuntimeException
{
    public $status;
    public $errorCode;
    public $fields;

    public function __construct(int $status, string $code, string $message, array $fields = [])
    {
        parent::__construct($message);
        $this->status = $status;
        $this->errorCode = $code;
        $this->fields = $fields;
    }

    /** True when the product should use its old email route: SampMail unreachable, a server error, a paused module or a limit. */
    public function canFallBack(): bool
    {
        return $this->status === 0 || $this->status >= 500 || $this->status === 429;
    }
}

class Client
{
    const VERSION = '1.0.0';
    private $base;
    private $key;
    private $timeout;
    private $retries;

    public function __construct(string $apiUrl, string $apiKey, float $timeout = 8.0, int $retries = 2)
    {
        if ($apiUrl === '') throw new \InvalidArgumentException('SampMail: apiUrl is required.');
        if (strpos($apiKey, 'smk_') !== 0) throw new \InvalidArgumentException('SampMail: apiKey must be a module API key (smk_…).');
        $base = rtrim($apiUrl, '/');
        if (substr($base, -3) === '/v1') $base = substr($base, 0, -3);
        $this->base = $base . '/v1';
        $this->key = $apiKey;
        $this->timeout = $timeout;
        $this->retries = $retries;
    }

    /** Same recipient, template and variables give the same key, so a double submit doesn't send twice. Matches the Node and Python clients. */
    public static function defaultIdempotencyKey(string $to, ?string $template, ?array $content, array $vars): string
    {
        ksort($vars, SORT_STRING);
        $v = [];
        foreach ($vars as $k => $val) $v[(string)$k] = (string)$val;
        $raw = json_encode([function_exists('mb_strtolower') ? mb_strtolower($to, 'UTF-8') : strtolower($to), $template, $content, (object)$v], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        return 'auto-' . substr(hash('sha256', $raw), 0, 40);
    }

    private function request(string $method, string $path, ?array $body = null): array
    {
        $last = null;
        for ($attempt = 0; $attempt <= $this->retries; $attempt++) {
            if ($attempt) usleep((int)(250000 * (2 ** ($attempt - 1))));
            $ch = curl_init($this->base . $path);
            $headers = ['Authorization: Bearer ' . $this->key, 'User-Agent: sampmail-php/' . self::VERSION];
            curl_setopt_array($ch, [CURLOPT_CUSTOMREQUEST => $method, CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT_MS => (int)($this->timeout * 1000), CURLOPT_FOLLOWLOCATION => false]);
            if ($body !== null) {
                $headers[] = 'Content-Type: application/json';
                curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
            }
            curl_setopt($ch, CURLOPT_HTTPHEADER, $headers);
            $text = curl_exec($ch);
            $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            $curlError = curl_error($ch);
            curl_close($ch);
            if ($text === false || $status === 0) {
                $last = new SampMailError(0, 'unreachable', "SampMail couldn't be reached: " . $curlError);
                continue;
            }
            $data = json_decode($text, true);
            if ($status >= 200 && $status < 300) return is_array($data) ? $data : [];
            $last = new SampMailError($status, $data['error'] ?? "http_$status", $data['message'] ?? "SampMail answered $status.", $data['fields'] ?? []);
            if ($status < 500 || $last->errorCode === 'module_paused') break;
        }
        throw $last;
    }

    /**
     * Queues one email. $o: template (stored template) or content (['subject', 'html', optional 'text']),
     * vars, idempotency_key, expires_in, unsubscribe_url (bulk mail: one-click List-Unsubscribe, https).
     */
    public function send(string $to, array $o): array
    {
        $template = $o['template'] ?? null;
        $content = $o['content'] ?? null;
        if (!$template === !$content) throw new \InvalidArgumentException('SampMail: pass either template or content.');
        $vars = [];
        foreach ($o['vars'] ?? [] as $k => $v) $vars[(string)$k] = (string)$v;
        $body = ['to' => $to, 'vars' => (object)$vars, 'idempotency_key' => $o['idempotency_key'] ?? self::defaultIdempotencyKey($to, $template, $content, $vars)];
        if ($template) $body['template'] = $template; else $body['content'] = $content;
        if (!empty($o['expires_in'])) $body['expires_in'] = (int)$o['expires_in'];
        if (!empty($o['unsubscribe_url'])) $body['unsubscribe_url'] = (string)$o['unsubscribe_url'];
        return $this->request('POST', '/send', $body);
    }

    public function status(string $messageId): array
    {
        return $this->request('GET', '/messages/' . rawurlencode($messageId));
    }

    /** Sends through SampMail, or calls $fallback($error) when SampMail can't take the message. Returns ['via' => …, 'result' => …]. */
    public function sendOrFallBack(string $to, array $o, callable $fallback): array
    {
        try {
            return ['via' => 'sampmail', 'result' => $this->send($to, $o)];
        } catch (SampMailError $e) {
            if (!$e->canFallBack()) throw $e;
            return ['via' => 'fallback', 'result' => $fallback($e), 'error' => $e];
        }
    }
}

/** Checks the SampMail-Signature header against the raw request body (file_get_contents('php://input')) and returns the event. */
function verify_webhook(string $secret, string $rawBody, ?string $signatureHeader, int $tolerance = 300, ?int $now = null): array
{
    $parts = [];
    foreach (explode(',', (string)$signatureHeader) as $p) {
        $kv = explode('=', trim($p), 2);
        if (count($kv) === 2) $parts[$kv[0]] = $kv[1];
    }
    if (!isset($parts['t'], $parts['v1']) || !ctype_digit($parts['t']) || strlen($parts['v1']) !== 64) throw new \UnexpectedValueException('SampMail webhook: missing or malformed SampMail-Signature header.');
    $t = (int)$parts['t'];
    if (abs(($now ?? time()) - $t) > $tolerance) throw new \UnexpectedValueException('SampMail webhook: signature is too old (or the clock is wrong).');
    $want = hash_hmac('sha256', $t . '.' . $rawBody, $secret);
    if (!hash_equals($want, $parts['v1'])) throw new \UnexpectedValueException("SampMail webhook: signature doesn't match.");
    return json_decode($rawBody, true);
}

if (PHP_SAPI === 'cli' && isset($argv) && realpath($argv[0]) === __FILE__) {
    if (count($argv) < 3) { fwrite(STDERR, "Usage: SampMail.php <to> <template> [vars-json]\n"); exit(2); }
    $m = new Client((string)getenv('SAMPMAIL_API_URL'), (string)getenv('SAMPMAIL_API_KEY'));
    try {
        $sent = $m->send($argv[1], ['template' => $argv[2], 'vars' => json_decode($argv[3] ?? '{}', true) ?: []]);
        $info = $m->status($sent['id']);
        echo json_encode(['id' => $sent['id'], 'status' => $info['status'], 'duplicate' => $sent['duplicate']]), "\n";
    } catch (SampMailError $e) {
        echo json_encode(['error' => $e->errorCode, 'status' => $e->status, 'message' => $e->getMessage(), 'canFallBack' => $e->canFallBack()]), "\n";
        exit(1);
    }
}
