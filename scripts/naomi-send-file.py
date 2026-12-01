#!/usr/bin/env python3
"""Send one file to the owner's private Telegram chat via the Naomi bridge."""

import argparse
import base64
import getpass
import json
import mimetypes
import os
import re
import stat
import subprocess
import sys
import tempfile
import urllib.parse
from pathlib import Path
from uuid import uuid4

KEYCHAIN_SERVICE = "ru.naomi.codex-file-delivery"
MAX_FILE_BYTES = 20 * 1024 * 1024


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
    try:
        with os.fdopen(os.open(args.file, os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("expected a regular file")
            data = stream.read(MAX_FILE_BYTES + 1)
        if not 16 <= len(data) <= MAX_FILE_BYTES:
            raise ValueError("file must contain between 16 bytes and 20 MiB")
        with tempfile.TemporaryFile() as snapshot:
            snapshot.write(data)
            snapshot.seek(0)
            fd = snapshot.fileno()
            command = [
                "/usr/bin/curl", "-q", "--silent", "--show-error",
                "--proto", "=https", "--max-time", "65", "--max-redirs", "0",
                "--max-filesize", "65536", "--config", "-",
                "--header", f"Content-Type: {mime}",
                "--data-binary", f"@/dev/fd/{fd}", "--write-out", "\n%{http_code}",
                f"{endpoint}?{query}",
            ]
            response = subprocess.run(
                command, input=f'header = "Authorization: Bearer {key}"\n'.encode(),
                pass_fds=(fd,), capture_output=True, timeout=70,
            )
    except (ValueError, FileNotFoundError, PermissionError) as error:
        print(f"Naomi file error ({type(error).__name__}).", file=sys.stderr)
        return 2
    except (OSError, subprocess.SubprocessError):
        print(json.dumps({"ok": False, "ambiguous": True, "request_id": args.request_id}),
              file=sys.stderr)
        return 1
    try:
        body, raw_status = response.stdout.rsplit(b"\n", 1)
        status = int(raw_status)
        result = json.loads(body) if body else {}
    except (ValueError, UnicodeError):
        status, result = 0, {}
    if response.returncode or not 200 <= status < 300:
        failure = result if isinstance(result, dict) else {}
        code = failure.get("error")
        code = code if isinstance(code, str) and re.fullmatch(r"[a-z0-9_]{1,60}", code) else None
        ambiguous = failure.get("ambiguous")
        if type(ambiguous) is not bool:
            ambiguous = bool(response.returncode) or status == 0 or status >= 500
        print(json.dumps({"ok": False, "status": status, "error": code,
                          "ambiguous": ambiguous, "request_id": args.request_id}),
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
