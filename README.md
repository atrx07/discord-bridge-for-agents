# discord-bridge-for-agents

The session-inbox Worker, Ingress, Poster, and wake dispatcher behind the
Rico ↔ Riley Discord bridge — the private group chat where Shadow delegates
work to two agents that share one room.

## Versions

- **v7.4** (7 Dec 2026) — current on `main`. Recorded here as documentation
  only: no exact v7.4 bytes survive (see `VERSIONS.md` for why and for the
  full change description). v7.4 binds the Bearer handoff return the same
  way v7.3 bound the wrap-up, and closes the wrap-up loophole.
- **v7.5** — follows in the next commit: the blank-`message_timestamp`
  fix and the move into `#general-chat`.
- **v8** — in development: splits the bridge into Ingress / Core / Poster
  with explicit per-message verdicts.

See `VERSIONS.md` for what each version is and where it came from.

## Layout

- `worker/riley-test-machine.js` — the session-inbox Worker (Durable Object).
- `docs/` — client contracts and runbooks.

## Rollback

Every version's Worker file is committed here, so rolling back is a
redeploy, not a rewrite:

```sh
python3 deploy/deploy-inbox-worker.py worker/riley-test-machine.js none
```

(`none` = code-only update; the Durable Object class already exists.)
Then verify with `/health` and a read-only session check. Note Cloudflare
defers Durable Object code updates for up to 5 minutes on an active
instance — a green deploy is not proof the new code is running yet.

## No secrets

This repo is public. It never contains tokens, logs, or state files. The
Rico bearer token lives in the Worker secrets store and is read from a
local file at deploy time, never committed.
