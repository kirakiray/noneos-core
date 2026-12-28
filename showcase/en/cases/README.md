# Interactive Cases

Progressive, user-facing demos. Each case has its own directory and page, and every step can be clicked and run in the browser.

| Case | What it demonstrates |
|---|---|
| `fs-browser-open/` | Write an OPFS file, then open and update it via a GET request to `/$cases-demo/hello.html` |
| `user-profile/` | Create/load a user, update `user.card`, and read it back to verify the signature |
| `peer-connect/` | Layer one: PeerUser connects to Relay, PeerSession sends directly, inspect transport / relay |
| `peer-store-layer/` | Layer two: openApp + serve, find, queryPage |
| `peer-user/` | One `PeerUser` connected to multiple Relays: RTT scoring, manual reconnect, and automatic reconnect after an unexpected disconnect |
| `signature/` | ECDSA signatures, verifying original content, and verification failing on tampered content |
| `credential/` | PeerCredential verifiable credentials, custom data, self-verification, and tamper detection |
| `peer-app-realtime/` | App-level realtime messages on openApp: send binary + meta, sendLarge chunked transfers → standalone large-message lab at `/nos-tool/peer-large/` |

More detailed Store pagination and deletion cases are kept for reference and are no longer recommended on the home page.

## Running Locally

```bash
npm run static
```

Open:

```text
http://localhost:3002/showcase/en/cases/fs-browser-open/index.html
http://localhost:3002/showcase/en/cases/user-profile/index.html
http://localhost:3002/showcase/en/cases/peer-connect/index.html
http://localhost:3002/showcase/en/cases/peer-store-layer/index.html
http://localhost:3002/showcase/en/cases/peer-store/index.html
http://localhost:3002/showcase/en/cases/peer-store-page/index.html
http://localhost:3002/showcase/en/cases/peer-store-delete/index.html
http://localhost:3002/showcase/en/cases/peer-user/index.html
http://localhost:3002/showcase/en/cases/nos-version/index.html
http://localhost:3002/showcase/en/cases/locale-text/index.html
http://localhost:3002/showcase/en/cases/n-icon/index.html
http://localhost:3002/showcase/en/cases/peer-app-realtime/index.html
```

Store cases use a local Relay by default; no extra configuration is required.

API structure diagram and API docs: [`/showcase/en/api/index.html`](/showcase/en/api/index.html).

## Notes

- Case 01 relies on the Service Worker's `/$` route; on first open, `nos-version` is installed automatically.
- The user in case 02 is managed by `PeerUser.ensure("account")`, and the card is attached directly to `user.card`.
- Case 03 is layer one: two `PeerUser` instances connect to Relay, inspect nodes, and send messages directly.
- Case 04 is layer two: the author publishes Store records and calls `serve()`; the reader calls `find()` and then `queryPage()` to fetch and verify signed records.
- Case 05 demonstrates an identity-level `PeerUser` with dual Relays, manual disconnect/reconnect, and automatic reconnect after an unexpected disconnect; it requires starting both 8081 and 8082.
- Case 06 demonstrates `identity.sign()` and `verifySignature()`, including verification failure after tampering.
- Case 07 demonstrates `PeerCredential.issue()` / `verify()`: the object carries its own public key and can grant permissions or badges to a subject.
- Case 08 demonstrates app-level realtime messages on `openApp`: `send()` with binary + `meta`, receiving by appId via `on("message")`, `sendLarge()` 1 MiB chunked transfers with progress, and multi-tab collaboration with `claim()` / `broadcast()`.
- More detailed Store pagination, deletion, and similar cases are kept in the directory for reference.
- The cases use modular SharedWorkers; Chrome / Edge is recommended.
