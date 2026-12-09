#!/usr/bin/env python3
"""Deploy riley-test-machine Worker with the SessionInbox Durable Object.

Reads the Worker JS file, builds the Cloudflare execute code (multipart
FormData with metadata + script), and calls the cloudflare CLI. Avoids
pasting the 40KB script by hand and keeps the argv under the ~128KB limit
(the JSON-encoded arguments are ~50KB).

Usage:
  python3 deploy-inbox-worker.py [worker_js_path] [tag]
Defaults: worker_js_path=riley-test-machine.js, tag=v1
  tag=v1 (or any label) = create the SessionInbox class via a
    new_sqlite_classes migration (first deploy only).
  tag=none = code-only update; omit the migrations field entirely.
    Use this when the class already exists with live instances, because
    Cloudflare rejects a new-sqlite-class migration for a class that is
    already depended on by existing Durable Objects (error 10074).

Metadata:
  - main_module worker.js, compatibility_date 2026-12-06
  - KV binding NONCES (dedc0524656c4ebe8e91c411d786414c)
  - DO binding INBOX -> class SessionInbox (same script)
  - secret_text RICO_TOKEN (value preserved in the Workers secrets store)
  - migrations new_sqlite_classes [SessionInbox], tag <tag> (free plan requires SQLite-backed DOs)

Exit 0 on success (prints the API result summary). Non-zero on failure.
"""
import json
import subprocess
import sys

WORKER_NAME = "riley-test-machine"
KV_NAMESPACE_ID = "dedc0524656c4ebe8e91c411d786414c"
COMPAT_DATE = "2026-12-06"


def main():
    worker_path = sys.argv[1] if len(sys.argv) > 1 else "riley-test-machine.js"
    tag = sys.argv[2] if len(sys.argv) > 2 else "v1"
    with open(worker_path, "r", encoding="utf-8") as f:
        worker_js = f.read()
    print(f"worker js: {len(worker_js)} bytes from {worker_path}", flush=True)
    # The secret_text binding requires the `text` property in the metadata
    # (API error 10021 otherwise). Read the token from the local file
    # (600 perms) at runtime — it never appears in tool output.
    with open("/home/hatch/workspace/riley-tunnel/rico-token", "r", encoding="utf-8") as f:
        rico_token = f.read().strip()

    # The execute code is an async arrow function. The Worker JS is embedded
    # as a JSON string literal (valid JS string). accountId is a built-in
    # variable in the execute sandbox.
    # Migration: only include it when creating the class (tag != "none").
    # A code-only update omits migrations, because Cloudflare rejects a
    # new-sqlite-class migration for a class with live instances (error 10074).
    if tag == "none":
        migrations_line = ""
    else:
        migrations_line = f'    migrations: {{ new_sqlite_classes: ["SessionInbox"], tag: "{tag}" }},\n'
    execute_code = (
        "async () => {\n"
        f"  const code = {json.dumps(worker_js)};\n"
        "  const metadata = {\n"
        '    main_module: "worker.js",\n'
        f'    compatibility_date: "{COMPAT_DATE}",\n'
        "    bindings: [\n"
        f'      {{ type: "kv_namespace", name: "NONCES", namespace_id: "{KV_NAMESPACE_ID}" }},\n'
        '      { type: "durable_object_namespace", name: "INBOX", class_name: "SessionInbox" },\n'
        f'      {{ type: "secret_text", name: "RICO_TOKEN", text: {json.dumps(rico_token)} }},\n'
        "    ],\n"
        f"{migrations_line}"
        "  };\n"
        "  const form = new FormData();\n"
        '  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));\n'
        '  form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");\n'
        f"  return cloudflare.request({{ method: \"PUT\", path: `/accounts/${{accountId}}/workers/scripts/{WORKER_NAME}`, body: form }});\n"
        "}"
    )
    args = {"code": execute_code}
    args_json = json.dumps(args)
    print(f"arguments json: {len(args_json)} bytes", flush=True)
    if len(args_json) > 120000:
        print("ERROR: arguments json exceeds safe argv size", file=sys.stderr)
        return 2
    proc = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", args_json,
         "--json-output-file", "/tmp/deploy-inbox-result.json"],
        capture_output=True, text=True, timeout=180,
    )
    print(proc.stdout)
    if proc.stderr:
        print(proc.stderr, file=sys.stderr)
    if proc.returncode != 0:
        print(f"cloudflare execute failed rc={proc.returncode}", file=sys.stderr)
        return proc.returncode
    # Summarise the result file (it may be large).
    try:
        with open("/tmp/deploy-inbox-result.json", "r", encoding="utf-8") as f:
            res = json.load(f)
        print("--- result summary ---")
        # The result is wrapped: {content:[{text: "<json string>"}]}
        text = res.get("content", [{}])[0].get("text", "")
        try:
            inner = json.loads(text)
            print(json.dumps(inner, indent=2)[:4000])
        except Exception:
            print(text[:4000])
    except Exception as e:
        print(f"(could not summarise result file: {e})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
