# RSA Chat (rebuild #2)

A working prototype, not a production system - legalities, real banking integrations and full security review are deliberately deferred.

## Why this file says "rebuild #2"
This project has been destroyed by a full sandbox container/disk reset **twice** now:
1. The first time, before any git repository existed here at all - everything was lost and rebuilt from scratch as a git repo specifically so that a future pause/resume of this sandbox couldn't erase progress again. That protected against several real pauses after that point (the environment sometimes misreports "Is a git repository: false" even when the repo is fully intact on disk - re-checking with `git status`/`git log` after any such pause always showed the work was still there).
2. It just happened a second time, in a way local git commits cannot protect against: the container's entire disk was discarded and replaced with a fresh one, not merely paused. A git repo living on that same disk offers no protection against the disk itself being thrown away. Everything was lost again: the full server, client, 11-language translation table, the entire 26-file automated test suite, and every commit.

The fix going forward is to push to a real external git remote (e.g. GitHub) after every milestone, not just commit locally - that is the only thing that actually survives this class of reset. A GitHub account is now connected to this session, but this session's GitHub integration cannot create new repositories via the API (it can only push to a repo the user creates and grants it access to) - pushing starts the moment that repo exists.

## Status
Phase 1-2: zero-dependency Node server (http/crypto/fs only), username+password auth with hashed+salted passwords, friend requests/accept/decline/remove, blocking, DMs and groups, live chat over Server-Sent Events, a minimal working client, an integer-cent wallet (demo starting balance), send money in chat, a payment PIN required above R200, and a daily spending limit.

Phase 3a - shops & escrowed orders (this commit): a one-time demo KYC step (`verify_start`) gates shop ownership and ordering; a verified user can open one shop with a category (food/grocery/retail/other) and up to 100 items; buyers browse/search shops by name or category, build a cart and check out; payment is escrowed on an order-specific ledger account at checkout and only released to the seller on completion, or refunded to the buyer on rejection/cancellation; sellers move an order forward through placed -> accepted -> preparing -> ready -> out_for_delivery -> completed, and buyers may cancel only while it's still placed/accepted/preparing. A "Shops" tab was added to the client (browse/my shop/orders sub-views, item management, cart + checkout). Along the way, a real pre-existing bug was found and fixed: the Chats/Friends/Profile tab buttons were never wired to a click handler, so tab switching silently did nothing.

## Still to rebuild
Rides (maps, road hazards, smart routing, ratings & disputes, in-trip chat, driver document checks), QR codes (one-time payment + add-friend), all 11 official South African languages, the other two merchant storefront tiers, media/Status/Shorts, stickers/GIFs, calls, live streaming, family circle location sharing, E2E encryption for DMs, device/session management, moderation & reporting, POPIA export/deletion, the installable PWA + Web Push notifications, and the bank-payout adapter admin flow. These will be rebuilt in roughly the same order as before, each with its own commit and test coverage.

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
