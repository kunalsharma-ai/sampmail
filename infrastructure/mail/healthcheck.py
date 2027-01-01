"""Whether every part listens: SMTP, sending, IMAP, mail rules, sign-in for sending, and the spam filter."""
import os, sys

listening = set()
for path in filter(os.path.exists, ("/proc/net/tcp", "/proc/net/tcp6")):
    with open(path) as f:
        for row in f.readlines()[1:]:
            _, local, _, state = row.split()[:4]
            if state == "0A":
                listening.add(int(local.rsplit(":", 1)[1], 16))
missing = {25, 465, 587, 993, 4190, 11332} - listening
if missing:
    sys.exit(f"nothing listens on port {', '.join(map(str, sorted(missing)))}")
