#!/usr/bin/env python3
"""Send one file to the owner's private Telegram chat via the Naomi bridge."""

import argparse
import base64
import getpass
import json
import mimetypes
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from uuid import uuid4

KEYCHAIN_SERVICE = "ru.naomi.codex-file-delivery"
MAX_FILE_BYTES = 20 * 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def load_config():
    record = subprocess.run(
        ["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE,
         "-a", getpass.getuser(), "-w"],
        capture_output=True, text=True, timeout=8, check=True,
    )
    config = json.loads(base64.b64decode(record.stdout.strip(), validate=True))
    if not isinstance(config, dict):
        raise ValueError("invalid Keychain entry")
    endpoint = urllib.parse.urlsplit(config["endpoint"])
    if (endpoint.scheme != "https" or not endpoint.hostname or endpoint.username or
            endpoint.password or endpoint.query or endpoint.fragment or
            endpoint.path != "/send/file"):
        raise ValueError("invalid Keychain endpoint")
    key = config["key"]
    if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{32,128}", key):
        raise ValueError("invalid Keychain key")
    return config["endpoint"], key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", type=Path)
    parser.add_argument("--caption", default="")
    parser.add_argument("--request-id", default=uuid4().hex)
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9._:-]{1,128}", args.request_id):
        parser.error("invalid request ID")
    if len(args.caption) > 1024:
        parser.error("caption exceeds 1024 characters")
    try:
        if not args.file.is_file():
            raise ValueError("expected a regular file")
        with args.file.open("rb") as stream:
            body = stream.read(MAX_FILE_BYTES + 1)
        if not 16 <= len(body) <= MAX_FILE_BYTES:
            raise ValueError("file must contain between 16 bytes and 20 MiB")
        endpoint, key = load_config()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"Naomi setup or file error ({type(error).__name__}).", file=sys.stderr)
        return 2

    query = urllib.parse.urlencode({
        "filename": args.file.name,
        "caption": args.caption,
        "idempotency_key": args.request_id,
    })
    mime = mimetypes.guess_type(args.file.name)[0] or "application/octet-stream"
    request = urllib.request.Request(
        f"{endpoint}?{query}", data=body, method="POST",
        headers={"Authorization": f"Bearer {key}", "Content-Type": mime},
    )
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=65) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        try:
            failure = json.loads(error.read(65536))
        except (ValueError, OSError):
            failure = {}
        if not isinstance(failure, dict):
            failure = {}
        code = failure.get("error")
        print(json.dumps({"ok": False, "status": error.code, "error": code,
                          "ambiguous": failure.get("ambiguous"), "request_id": args.request_id}),
              file=sys.stderr)
        return 1
    except (OSError, ValueError):
        print(json.dumps({"ok": False, "ambiguous": True, "request_id": args.request_id}),
              file=sys.stderr)
        return 1
    message_ids = result.get("message_ids") if isinstance(result, dict) else None
    if (not isinstance(message_ids, list) or not message_ids or result.get("ok") is not True
            or not all(type(value) is int and value > 0 for value in message_ids)):
        print(json.dumps({"ok": False, "ambiguous": True, "request_id": args.request_id}),
              file=sys.stderr)
        return 1
    print(json.dumps({"ok": True, "message_ids": message_ids,
                      "already_sent": result.get("already_sent", False), "request_id": args.request_id}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
