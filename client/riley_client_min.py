#!/usr/bin/env python3
"""Minimal Riley signed client (rebuild 22 Dec 2026). Test room only.
Key provisioning separate: RILEY_KEY=/path/private.pem RILEY_KID=riley-2026-01
Commands: keygen <dir> | resolve | ack <wake> <session> | history <session> [after]
          claim <session> <msg_id...> | reply <claim> <session> <gen> <text> <msg_id...>
          status <post_intent_id> | selftest
Signing: Ed25519 via openssl pkeyutl -rawin. Canonicals per core-client-contract-final.md §2."""
import base64, json, os, secrets, subprocess, sys, time, urllib.request
BASE = "https://riley-test-machine.arppithandrewsee.workers.dev"
CH = "1579231795344314450"
KID = os.environ.get("RILEY_KID", "riley-2026-01")
KEY = os.environ.get("RILEY_KEY", "")

def sign(canonical):
    open("/tmp/riley-sign-input.txt", "w").write(canonical)
    p = subprocess.run(["openssl", "pkeyutl", "-sign", "-inkey", KEY, "-rawin",
                        "-in", "/tmp/riley-sign-input.txt"], capture_output=True)
    if p.returncode: raise RuntimeError(p.stderr.decode()[:300])
    return base64.b64encode(p.stdout).decode()

def envelope(action, canonical_tail, extra):
    ts = str(int(time.time())); nonce = secrets.token_hex(16)
    body = {"kid": KID, "ts": ts, "nonce": nonce, "action": action, **extra}
    body["sig"] = sign("\n".join([KID, ts, nonce] + canonical_tail))
    return body

def post(path, body):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "Riley-Min-Client/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r: return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"ok": False, "http": e.code, "body": e.read().decode()[:500]}

def base(action, event, text, extra):
    return envelope(action, [action, event, text], extra)

cmd = sys.argv[1] if len(sys.argv) > 1 else "selftest"
if cmd == "keygen":
    d = sys.argv[2]; os.makedirs(d, exist_ok=True)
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
    print(json.dumps(post(f"/session/{s}/history?after_seq={after}&limit=50",
        base("history", s, f"{after}:50", {"session_id": s})), indent=2))
elif cmd == "claim":
    s, ids = sys.argv[2], sys.argv[3:]
    print(json.dumps(post("/core/v8/claim",
        base("claim", s, "", {"session_id": s, "agent": "riley", "covered_msg_ids": ids})), indent=2))
elif cmd == "reply":
    claim, s, gen, text, ids = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6:]
    csv = ",".join(sorted(ids))
    body = envelope("turn_reply", ["turn_reply", claim, text, csv, gen, "", s, ""],
        {"turn_id": claim, "reply_text": text, "covered_msg_ids": ids,
         "generation": int(gen), "handoff_to": "", "session_id": s, "handoff_ref": "",
         "channel_id": CH})
    print(json.dumps(post("/machine", body), indent=2))
elif cmd == "status":
    pid = sys.argv[2]
    print(json.dumps(post("/core/v8/post/status",
        base("post_status", pid, "", {"post_intent_id": pid})), indent=2))
elif cmd == "selftest":
    # offline: sign + verify with public key, no network
    msg = "offline-selftest"
    sig = base64.b64decode(sign(msg))
    open("/tmp/riley-selftest.sig", "wb").write(sig)
    pub = os.environ["RILEY_PUB"]
    open("/tmp/riley-sign-input.txt", "w").write(msg)
    p = subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-inkey", pub,
                        "-rawin", "-in", "/tmp/riley-sign-input.txt",
                        "-sigfile", "/tmp/riley-selftest.sig"], capture_output=True)
    print("verify ok" if p.returncode == 0 else f"verify FAILED {p.stderr.decode()[:200]}")
