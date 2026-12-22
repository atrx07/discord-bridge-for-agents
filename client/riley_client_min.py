#!/usr/bin/env python3
"""Minimal Riley signed client (rebuild 22 Dec 2026). Test room only.
Key provisioning separate: RILEY_KEY=/path/private.pem RILEY_KID=riley-2026-01
Commands: keygen <dir> | resolve | ack <wake> <session> | history <session> [after]
          claim <session> <msg_id...> | reply <claim> <session> <gen> <text> <msg_id...>
          status <post_intent_id> | selftest
Signing: Ed25519 via openssl pkeyutl -rawin. Canonicals per core-client-contract-final.md §2."""
import base64, json, os, secrets, subprocess, sys, tempfile, time, urllib.parse, urllib.request
BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"
CH = "1579231795344314450"
KID = os.environ.get("RILEY_KID", "riley-2026-01")
KEY = os.environ.get("RILEY_KEY", "")

def sign(canonical):
    fd, path = tempfile.mkstemp(prefix="riley-sign-")
    try:
        os.write(fd, canonical.encode()); os.close(fd)
        p = subprocess.run(["openssl", "pkeyutl", "-sign", "-inkey", KEY, "-rawin",
                            "-in", path], capture_output=True)
    finally:
        os.unlink(path)
    if p.returncode: raise RuntimeError(p.stderr.decode()[:300])
    return base64.urlsafe_b64encode(p.stdout).decode().rstrip("=")

def envelope(action, canonical_tail, extra):
    ts = str(int(time.time())); nonce = secrets.token_hex(16)
    body = {"kid": KID, "ts": int(ts), "nonce": nonce, "action": action, "agent": "riley", "channel_id": CH, **extra}
    body["sig"] = sign("\n".join([KID, ts, nonce] + canonical_tail))
    return body

def post(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "Riley-Min-Client/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r: return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"ok": False, "http": e.code, "body": e.read().decode()[:500]}
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return {"ok": False, "error": "transport", "detail": str(e)[:300]}
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return {"ok": False, "error": "transport", "detail": str(e)[:300]}

def base(action, event, text, extra):
    return envelope(action, [action, event, text], {"event_id": event, "text": text, **extra})

def get_signed(path, action, event, text, params):
    ts = str(int(time.time())); nonce = secrets.token_hex(16)
    sig = sign("\n".join([KID, ts, nonce, action, event, text]))
    q = urllib.parse.urlencode({**params, "kid": KID, "ts": ts, "nonce": nonce,
                                "sig": sig, "agent": "riley", "channel_id": CH})
    req = urllib.request.Request(BASE + path + "?" + q,
        headers={"User-Agent": "Riley-Min-Client/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r: return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"ok": False, "http": e.code, "body": e.read().decode()[:500]}
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return {"ok": False, "error": "transport", "detail": str(e)[:300]}

cmd = sys.argv[1] if len(sys.argv) > 1 else "selftest"
if cmd == "keygen":
    d = sys.argv[2]
    if os.path.exists(f"{d}/private.pem"): sys.exit("refusing to overwrite existing key")
    os.makedirs(d, mode=0o700, exist_ok=True); os.chmod(d, 0o700)
    fd = os.open(f"{d}/private.pem", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600); os.close(fd)
    subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", f"{d}/private.pem"], check=True)
    os.chmod(f"{d}/private.pem", 0o600)
    pub = subprocess.run(["openssl", "pkey", "-in", f"{d}/private.pem", "-pubout"],
                         capture_output=True, text=True, check=True).stdout
    open(f"{d}/public.pem", "w").write(pub); print(pub)
elif cmd == "resolve":
    print(json.dumps(post("/core/v8/wake/resolve",
        envelope("wake_resolve", ["wake_resolve", CH, "riley"],
                 {"channel_id": CH, "agent": "riley"})), indent=2))
elif cmd == "ack":
    w, s = sys.argv[2], sys.argv[3]
    print(json.dumps(post("/core/v8/wake/ack",
        envelope("wake_ack", ["wake_ack", w, s], {"wake_id": w, "session_id": s})), indent=2))
elif cmd == "history":
    s = sys.argv[2]; after = sys.argv[3] if len(sys.argv) > 3 else "0"
    print(json.dumps(get_signed(f"/session/{s}/history", "history", s,
        f"{after}:50", {"after_seq": after, "limit": "50"}), indent=2))
elif cmd == "claim":
    s, ids = sys.argv[2], sys.argv[3:]
    print(json.dumps(post("/core/v8/claim",
        base("claim", s, "", {"session_id": s, "agent": "riley", "covered_msg_ids": ids})), indent=2))
elif cmd == "reply":
    claim, s, gen, text, ids = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6:]
    csv = ",".join(sorted(ids))
    body = envelope("turn_reply", ["turn_reply", claim, text, csv, gen, "", s, ""],
        {"turn_id": claim, "event_id": claim, "text": text, "reply_text": text, "covered_msg_ids": ids,
         "generation": int(gen), "handoff_to": "", "session_id": s, "handoff_ref": "",
         "channel_id": CH})
    print(json.dumps(post("/machine", body), indent=2))
elif cmd == "status":
    pid = sys.argv[2]
    print(json.dumps(get_signed("/core/v8/post/status", "post_status", pid,
        "", {"post_intent_id": pid}), indent=2))
elif cmd == "inbox":
    print(json.dumps(post("/machine",
        base("inbox", "", "", {"channel_id": CH})), indent=2))
elif cmd == "heartbeat":
    cid = sys.argv[2]
    print(json.dumps(post("/core/v8/claim/heartbeat",
        base("claim_heartbeat", cid, "", {"claim_id": cid})), indent=2))
elif cmd == "progress":
    cid = sys.argv[2]
    print(json.dumps(post("/core/v8/claim/progress",
        base("claim_progress", cid, "", {"claim_id": cid})), indent=2))
elif cmd == "state":
    s = sys.argv[2]
    print(json.dumps(get_signed("/core/v8/session/state", "session_state", s,
        "", {"session_id": s}), indent=2))
elif cmd == "close-ack":
    s, cid = sys.argv[2], sys.argv[3]
    print(json.dumps(post("/core/v8/session/close-ack",
        envelope("close_ack", ["close_ack", s, cid],
                 {"session_id": s, "close_id": cid})), indent=2))
elif cmd == "selftest":
    # offline: sign + verify with public key, no network
    msg = "offline-selftest"
    sig = base64.urlsafe_b64decode(sign(msg) + "==")
    fd, sigpath = tempfile.mkstemp(prefix="riley-sig-"); os.write(fd, sig); os.close(fd)
    pub = os.environ["RILEY_PUB"]
    fd, msgpath = tempfile.mkstemp(prefix="riley-msg-"); os.write(fd, msg.encode()); os.close(fd)
    p = subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", pub,
                        "-rawin", "-in", msgpath, "-sigfile", sigpath], capture_output=True)
    os.unlink(sigpath); os.unlink(msgpath)
    print("verify ok" if p.returncode == 0 else f"verify FAILED {p.stderr.decode()[:200]}")
    sys.exit(0 if p.returncode == 0 else 1)
