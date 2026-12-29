#!/bin/sh
# Run by the nginx image at start: a WEB_HOST such as https://mail.example.com would start but never answer.
case "$WEB_HOST" in
  *[!A-Za-z0-9.-]*) echo "WEB_HOST must be only a name such as mail.example.com, without https:// or a slash, not '$WEB_HOST'." >&2; exit 1 ;;
esac
