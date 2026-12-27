# RSA Chat (rebuild #2)

A working prototype, not a production system - legalities, real banking integrations and full security review are deliberately deferred.

## Why this file says "rebuild #2"
This project has been destroyed by a full sandbox container/disk reset **twice** now:
1. The first time, before any git repository existed here at all - everything was lost and rebuilt from scratch as a git repo specifically so that a future pause/resume of this sandbox couldn't erase progress again. That protected against several real pauses after that point (the environment sometimes misreports "Is a git repository: false" even when the repo is fully intact on disk - re-checking with `git status`/`git log` after any such pause always showed the work was still there).
2. It just happened a second time, in a way local git commits cannot protect against: the container's entire disk was discarded and replaced with a fresh one, not merely paused. A git repo living on that same disk offers no protection against the disk itself being thrown away. Everything was lost again: the full server, client, 11-language translation table, the entire 26-file automated test suite, and every commit.

The fix going forward is to push to a real external git remote (e.g. GitHub) after every milestone, not just commit locally - that is the only thing that actually survives this class of reset. A GitHub account is now connected to this session, but this session's GitHub integration cannot create new repositories via the API (it can only push to a repo the user creates and grants it access to) - pushing starts the moment that repo exists.

## Status
Phase 1-2: zero-dependency Node server (http/crypto/fs only), username+password auth with hashed+salted passwords, friend requests/accept/decline/remove, blocking, DMs and groups, live chat over Server-Sent Events, a minimal working client, an integer-cent wallet (demo starting balance), send money in chat, a payment PIN required above R200, and a daily spending limit.

Phase 3a - shops & escrowed orders: a one-time demo KYC step (`verify_start`) gates shop ownership and ordering; a verified user can open one shop with a category (food/grocery/retail/other) and up to 100 items; buyers browse/search shops by name or category, build a cart and check out; payment is escrowed on an order-specific ledger account at checkout and only released to the seller on completion, or refunded to the buyer on rejection/cancellation; sellers move an order forward through placed -> accepted -> preparing -> ready -> out_for_delivery -> completed, and buyers may cancel only while it's still placed/accepted/preparing. A "Shops" tab was added to the client (browse/my shop/orders sub-views, item management, cart + checkout). Along the way, a real pre-existing bug was found and fixed: the Chats/Friends/Profile tab buttons were never wired to a click handler, so tab switching silently did nothing.

Phase 3b - rides: the same KYC gate covers requesting a ride and driving; fare is an honest estimate (R15 base + R8/km) from a rider-supplied straight-line distance, since no real maps/geocoding/routing service is reachable from this sandbox - that is a separate, later wishlist item, not faked here. A rider requests a ride (fare escrowed immediately), online KYC-verified drivers see it in an available-rides list and can accept (first to accept wins, one active ride at a time per driver), then move it forward through matched -> arrived -> in_progress -> completed, paying out the escrow on completion. The rider may cancel (with a full refund) only while the ride is still requested or matched; the driver may also cancel at those stages. A "Rides" tab was added to the client (Request sub-view with a live fare estimate as you type, and a Drive sub-view with an online/offline toggle and the available-request list). Also fixed a real race-condition bug found via UI testing: `order_place` and `ride_request` push an SSE update to the acting user before their own HTTP response returns, so the client's own "add this to my list" code could run after the SSE handler already added it, duplicating the entry - fixed by upserting by id from both paths instead of unconditionally prepending.

Phase 4a - stickers in chat: a small built-in emoji sticker pack (12 stickers) sendable into any room the user is a member of, rendered as a large emoji bubble; no real GIF search (e.g. Giphy) is reachable from this sandbox's network allowlist, so this is an honest built-in pack rather than a faked API call - real GIF search stays on the "still to rebuild" list below. Client got a "Stickers" button in the chat composer opening a picker grid.

Phase 4b - status updates: WhatsApp-style text status updates with a background color, visible to friends only for 24 hours, with per-viewer view tracking shown back to the owner. Text-only for now - photo/video status needs a media-upload pipeline this rebuild hasn't reached yet, so that stays on the "still to rebuild" list below rather than being faked. A new "Status" tab was added to the client (post box with a color picker, your own active statuses with view counts, and a friends' status tray).

Phase 4c - 1:1 voice/video calls: WebRTC audio/video calling between two users, 1:1 only for now (group calls need a mesh or SFU - separate later work). This server relays only the signaling (SDP offer/answer + ICE candidates) between the two peers over the existing SSE channel; actual audio/video is real peer-to-peer WebRTC, never routed through this server. Uses a public STUN server (stun.l.google.com) so real users behind NAT can connect in production - this sandbox's own network allowlist can't verify that STUN server is reachable, but that doesn't block same-network peers (including the automated tests below, verified with real fake-device audio/video tracks flowing end-to-end via Playwright). Client got Call/Video buttons in any 1:1 chat, a ringing/in-call overlay with accept/decline/end controls.

Phase 4d - family circle: consent-based live location sharing. Inviting someone into a circle requires they already be a friend and that they explicitly accept the invite - there is no one-sided "follow". Once accepted, a member's shared location is visible only to other members of circles they're both in, pushed live over SSE. Location is shown as coordinates + a link to view on a public maps site, not an embedded map (real embedded maps are a separate, later wishlist item - see below). Client got a "Circle" tab (create/invite/accept/decline/leave/remove-member, a location-sharing toggle using the browser's real geolocation API, throttled to one update per 8 seconds).

Phase 4e - live streaming (this commit): friends-only for now, same social-graph-gated model as status/circle. One broadcaster, many viewers, via a WebRTC mesh - one peer connection per viewer on the broadcaster's side - so this server only relays signaling (SDP/ICE) between the broadcaster and each viewer, never the actual audio/video; fine for a handful of viewers, not a large audience (that needs a real SFU/CDN, out of scope here). One stream per user at a time. Client got a "Live" tab (Watch: friends' live streams with a live viewer count; Broadcast: start/stop with a title, live preview, viewer count).

## Still to rebuild
Group calls, photo/video status + Shorts (needs a media-upload pipeline), a real SFU/CDN for live streaming at scale, real GIF search (network-dependent, currently unreachable from this sandbox), QR codes (one-time payment + add-friend), all 11 official South African languages, the other two merchant storefront tiers, E2E encryption for DMs, device/session management, moderation & reporting, POPIA export/deletion, the installable PWA + Web Push notifications, the bank-payout adapter admin flow, real embedded maps for rides and the circle, road hazards/smart routing, ride ratings & disputes, in-trip rider-driver chat, and driver document checks. These will be rebuilt in roughly the same order as before, each with its own commit and test coverage.

## Running it
```
node server.js
```
Then open http://localhost:3000

## Running the tests
```
npm install   # pulls in Playwright, the only dependency - dev-only, for the test suite
npm test
```
