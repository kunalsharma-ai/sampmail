"""A stand-in for Stalwart in tests: takes signed-in mail on 465 (TLS) and prints each message as one JSON line."""
import base64, json, socketserver, ssl, sys

ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain("/tls/relay.pem", "/tls/relay.key")
USER, PASSWORD = sys.argv[1], sys.argv[2]


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        say = lambda t: self.wfile.write(t.encode() + b"\r\n")
        line = lambda: self.rfile.readline().decode("utf8", "replace").rstrip("\r\n")
        signed_in, sender, to = False, None, []
        say("220 relay ESMTP")
        while cmd := line():
            verb = cmd.split(" ")[0].upper()
            if verb == "EHLO":
                say("250-relay"); say("250 AUTH PLAIN")
            elif verb == "AUTH":
                _, _, *first = cmd.split(" ")
                if not first:
                    say("334 ")
                _, user, password = base64.b64decode(first[0] if first else line()).decode().split("\0")
                signed_in = (user, password) == (USER, PASSWORD)
                say("235 ok" if signed_in else "535 wrong password")
            elif verb in ("MAIL", "RCPT") and not signed_in:
                say("530 sign in first")
            elif verb == "MAIL":
                sender, to = cmd.split("<")[1].split(">")[0], []; say("250 ok")
            elif verb == "RCPT":
                to.append(cmd.split("<")[1].split(">")[0]); say("250 ok")
            elif verb == "DATA":
                say("354 go on")
                text = []
                while (row := line()) != ".":
                    text.append(row)
                print(json.dumps({"from": sender, "to": to, "text": "\n".join(text)}), flush=True)
                say("250 ok")
            elif verb == "QUIT":
                say("221 bye"); return
            else:
                say("250 ok")


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = daemon_threads = True

    def get_request(self):
        s, a = super().get_request()
        return ctx.wrap_socket(s, server_side=True), a


Server(("", 465), Handler).serve_forever()
