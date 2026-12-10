import hashlib
import hmac
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from sampmail import SampMail, SampMailError, default_idempotency_key, verify_webhook

KEY = "smk_test_1234567890"


class Stub(BaseHTTPRequestHandler):
    answers = []
    seen = []

    def _answer(self):
        n = int(self.headers.get("content-length") or 0)
        Stub.seen.append((self.command, self.path, {k.lower(): v for k, v in self.headers.items()}, json.loads(self.rfile.read(n)) if n else None))
        status, body = Stub.answers.pop(0)
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = _answer

    def log_message(self, *a):
        pass


class ClientTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), Stub)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = "http://127.0.0.1:%d/v1/" % cls.srv.server_port

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def setUp(self):
        Stub.answers, Stub.seen = [], []

    def test_send_template(self):
        Stub.answers = [(202, {"id": "m1", "status": "queued", "duplicate": False})]
        r = SampMail(self.url, KEY).send("Anita@Example.com", template="verify-email", vars={"code": "482913", "minutes": 10})
        self.assertEqual(r["id"], "m1")
        method, path, headers, body = Stub.seen[0]
        self.assertEqual((method, path), ("POST", "/v1/send"))
        self.assertEqual(headers["authorization"], "Bearer " + KEY)
        self.assertEqual(body["vars"], {"code": "482913", "minutes": "10"})
        self.assertEqual(body["idempotency_key"], default_idempotency_key("anita@example.com", "verify-email", None, {"minutes": "10", "code": "482913"}))

    def test_retries_server_errors_not_client_errors(self):
        Stub.answers = [(502, {}), (202, {"id": "m2", "status": "queued", "duplicate": True})]
        self.assertEqual(SampMail(self.url, KEY).send("a@b.co", template="t", idempotency_key="key-12345678")["id"], "m2")
        self.assertEqual(len(Stub.seen), 2)
        Stub.answers, Stub.seen = [(400, {"error": "missing_variables", "message": "The template needs: code."})], []
        with self.assertRaises(SampMailError) as c:
            SampMail(self.url, KEY).send("a@b.co", template="t")
        self.assertEqual(c.exception.code, "missing_variables")
        self.assertFalse(c.exception.can_fall_back)
        self.assertEqual(len(Stub.seen), 1)

    def test_fall_back_when_paused(self):
        Stub.answers = [(503, {"error": "module_paused", "message": "Paused."})]
        via, result = SampMail(self.url, KEY).send_or_fall_back(lambda e: "old-route", to="a@b.co", template="t")
        self.assertEqual((via, result), ("fallback", "old-route"))
        self.assertEqual(len(Stub.seen), 1)

    def test_unreachable_can_fall_back(self):
        with self.assertRaises(SampMailError) as c:
            SampMail("http://127.0.0.1:9", KEY, timeout=1, retries=0).send("a@b.co", template="t")
        self.assertEqual(c.exception.status, 0)
        self.assertTrue(c.exception.can_fall_back)

    def test_verify_webhook(self):
        secret, body, t = "whsec_abc", json.dumps({"event": "message.accepted"}), 1800000000
        sig = "t=%d,v1=%s" % (t, hmac.new(secret.encode(), ("%d.%s" % (t, body)).encode(), hashlib.sha256).hexdigest())
        self.assertEqual(verify_webhook(secret, body, sig, now=t)["event"], "message.accepted")
        with self.assertRaises(ValueError):
            verify_webhook(secret, body + " ", sig, now=t)
        with self.assertRaises(ValueError):
            verify_webhook(secret, body, sig, now=t + 301)
        with self.assertRaises(ValueError):
            verify_webhook(secret, body, None)


if __name__ == "__main__":
    unittest.main()
