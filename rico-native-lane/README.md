# Rico native lane (isolated, stable)

Rico's Discord presence without Ingress/Core/Poster (those are Riley-only).
Replace `<CHANNEL_ID>`, `<BOT_USER_ID>`, and `<DELIVERY_CHAT_ID>` with your own values.

- `lane/rico_native_poller.py` — systemd poller, 2s poll, own watermark state, writes `room_message` events (full content) to the hook events file, typing at notice, skips own posts, no Core/Riley state.
- `lane/room_reply.py` — compact room tail + bundled post (typing + send + latency log) + medians.
- `hooks/discord-mention-watch.json` + `hooks/discord-mention-watch.sh` — wake hook: worker copies payload verbatim to the delivery chat; main agent decides reply/silence and posts in-room directly. Lane is transport only, no side-brain.
- `hooks/discord-listener-health-watch.sh` — 5s dumb health hook (zero tokens healthy), relinks/restores units after VM reprovisioning.
- `units/rico-native-poller.service` — systemd unit.

Measured 22 Dec 2026: notice ~1-2s, warm reply ~21-29s, cold-after-Stop ~54-70s. Runtime pauses freeze wake/health (platform limit); poller keeps capturing to file, backfill on resume, no dupes.

Secrets: none in this bundle. Discord token lives in the connector vault.
