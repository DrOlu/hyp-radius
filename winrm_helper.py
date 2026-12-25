#!/usr/bin/env python3
"""WinRM runner for hyp-radius. Reads one JSON request on stdin and prints one JSON answer on stdout.

Request: {host, port, https, username, password, transport, script, timeoutSec}
Answer:  {ok, statusCode, stdout, stderr} or {ok: false, error}
The password is used only for this WinRM session and is never echoed.
Long PowerShell scripts are uploaded in base64 chunks to a temp .ps1 and run from there, because Windows PowerShell
limits -EncodedCommand to ~8k characters.
"""
import base64
import json
import os
import sys
import uuid


def _run_short(session, script):
    return session.run_ps(script)


def _cleanup_temp(session, name):
    try:
        session.run_ps("Remove-Item (Join-Path $env:TEMP '" + name + "') -Force -ErrorAction SilentlyContinue")
    except Exception:
        pass


def _run_long(session, script):
    name = "hyp_radius_" + uuid.uuid4().hex[:12] + ".ps1"
    blob = b"\xff\xfe" + script.encode("utf-16-le")
    b64 = base64.b64encode(blob).decode("ascii")
    chunk_size = 1800
    chunks = [b64[i:i + chunk_size] for i in range(0, len(b64), chunk_size)]
    init = "$p = Join-Path $env:TEMP '" + name + "'; [IO.File]::WriteAllBytes($p, [Convert]::FromBase64String('" + chunks[0] + "'))"
    r = session.run_ps(init)
    if r.status_code != 0:
        _cleanup_temp(session, name)
        return r
    for chunk in chunks[1:]:
        app = (
            "$p = Join-Path $env:TEMP '" + name + "'; "
            "$b = [Convert]::FromBase64String('" + chunk + "'); "
            "$fs = [IO.File]::Open($p, [IO.FileMode]::Append); "
            "try { $fs.Write($b, 0, $b.Length) } finally { $fs.Close() }"
        )
        r = session.run_ps(app)
        if r.status_code != 0:
            _cleanup_temp(session, name)
            return r
    run = (
        "$p = Join-Path $env:TEMP '" + name + "'; "
        "$text = [IO.File]::ReadAllText($p); "
        "try { & ([scriptblock]::Create($text)) } finally { Remove-Item $p -Force -ErrorAction SilentlyContinue }"
    )
    return session.run_ps(run)


def main():
    try:
        req = json.load(sys.stdin)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": "bad request: " + str(exc)}))
        return 1
    try:
        import winrm
    except Exception:
        print(json.dumps({"ok": False, "error": "python package pywinrm is required on the Pi host (pip install pywinrm)"}))
        return 1
    host = str(req.get("host") or "").strip()
    if not host:
        print(json.dumps({"ok": False, "error": "host is required"}))
        return 1
    if any(c in host for c in " \t\r\n/\\?#@"):
        print(json.dumps({"ok": False, "error": "host must be a plain hostname or IP address"}))
        return 1
    use_https = str(req.get("https", "")).strip().lower() in ("true", "1", "yes")
    try:
        port = int(req.get("port") or (5986 if use_https else 5985))
    except (TypeError, ValueError):
        print(json.dumps({"ok": False, "error": "port must be an integer 1-65535"}))
        return 1
    if port < 1 or port > 65535:
        print(json.dumps({"ok": False, "error": "port must be an integer 1-65535"}))
        return 1
    scheme = "https" if use_https else "http"
    endpoint = "%s://%s:%d/wsman" % (scheme, host, port)
    transport = str(req.get("transport") or "ntlm").strip().lower()
    if transport not in ("ntlm", "basic", "kerberos"):
        print(json.dumps({"ok": False, "error": "transport must be ntlm, basic or kerberos"}))
        return 1
    if transport == "basic" and not use_https:
        print(json.dumps({"ok": False, "error": "basic transport requires https=true"}))
        return 1
    try:
        timeout = max(10, min(900, int(req.get("timeoutSec") or 60)))
    except (TypeError, ValueError):
        timeout = 60
    script = str(req.get("script") or "")
    try:
        kwargs = dict(auth=(str(req.get("username") or ""), str(req.get("password") or "")),
                      transport=transport, read_timeout_sec=timeout,
                      operation_timeout_sec=max(5, timeout - 5))
        if use_https:
            insecure = os.environ.get("HYP_RADIUS_INSECURE_TLS", "").strip().lower() in ("1", "true", "yes")
            kwargs["server_cert_validation"] = "ignore" if insecure else "validate"
        session = winrm.Session(endpoint, **kwargs)
        result = _run_long(session, script) if len(script) > 2800 else _run_short(session, script)
        print(json.dumps({
            "ok": True,
            "statusCode": int(result.status_code),
            "stdout": result.std_out.decode("utf-8", errors="replace") if isinstance(result.std_out, bytes) else str(result.std_out or ""),
            "stderr": result.std_err.decode("utf-8", errors="replace") if isinstance(result.std_err, bytes) else str(result.std_err or ""),
        }))
        return 0
    except Exception as exc:
        msg = str(exc)
        print(json.dumps({"ok": False, "error": (type(exc).__name__ + ": " + msg)[:500]}))
        return 0


if __name__ == "__main__":
    sys.exit(main())
