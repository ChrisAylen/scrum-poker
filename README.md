# 🃏 Scrum Poker — decentralised, serverless planning poker

A small planning-poker (scrum poker) web app that runs **entirely peer-to-peer**
with **no backend server**:

- **WebAssembly core** — all game logic (state machine, vote validation,
  tallying, wire protocol) is written in Rust and compiled to WASM with
  [`wasm-bindgen`]/`wasm-pack`.
- **WebRTC data channels** — votes and state sync travel directly between
  browsers. Signalling is manual: the host copies an *invite code* to players
  and pastes back their *answer codes*. No server ever sees your votes.
- **Responsive UI** — works on phones and desktops, dark theme, no build step
  required to run.

```
┌────────────┐   invite/answer codes (copy & paste, any channel)
│  Host      │◄──────────────────────────────────────────►┐
│ (browser)  │                                            │
│            │   WebRTC data channel (votes + state sync) │
│            │◄──────────────────────────────────────────►│  Guest 1
│            │◄──────────────────────────────────────────►│  Guest 2  …
└────────────┘                                            ┘
```

## Run it locally

You only need any static file server (the WASM module cannot load from
`file://` URLs).

**Option A — Node (zero dependencies):**

```bash
cd web
npm start          # or: node server.js
# open http://localhost:8080
```

**Option B — Python:**

```bash
cd web
python3 -m http.server 8080
# open http://localhost:8080
```

**Option C — any static host:** serve the `web/` directory (e.g. GitHub
Pages, `npx serve web`).

> **Two devices?** Serve the folder from your machine and open the same
> LAN address (e.g. `http://192.168.1.20:8080`) on each device — or host the
> `web/` folder anywhere static.

## Play

1. **Host**: enter your name → *Create room*. Generate an invite code and
   send it to each player (chat, email, QR — anything).
2. **Guest**: enter your name → *Join room* → paste the invite code → send
   the generated **answer code** back to the host.
3. Host pastes each answer code → *Connect*. Players appear in the guest list.
4. Host sets the story, presses **Start voting**; everyone picks Fibonacci
   cards (or a custom value); host presses **Reveal** to see the average,
   median, distribution and outliers. **Next round** keeps everyone and
   clears votes.

Public STUN servers are used only for NAT traversal (discovering your
public address) — standard WebRTC practice. No application server exists;
once connected, all traffic is direct browser-to-browser.

## Project layout

```
core/            Rust crate — game logic, protocol, tallying (unit-tested)
  src/lib.rs     GameState, Message protocol, wasm-bindgen exports
web/             Frontend (plain ES modules, no framework, no build step)
  index.html     UI
  styles.css     Responsive dark theme
  app.js         WebRTC wiring + rendering
  server.js      Zero-dependency static dev server
  pkg/           Prebuilt WASM package (committed so the app runs as-is)
```

## Rebuild the WASM (optional)

The `web/pkg/` directory is committed, so you don't need Rust to run the
app. To rebuild after changing `core/`:

```bash
rustup target add wasm32-unknown-unknown   # once
cargo install wasm-pack                    # once
cd core
cargo test                                 # run unit tests
wasm-pack build --target web --out-dir ../web/pkg --release
```

## Tests

```bash
cd core && cargo test
```

Covers vote validation, tally maths (average/median/min/max), outlier
detection, deck locking, protocol round-trips and state sync serialisation.

## Download / clone

```bash
git clone git@github.com:ChrisAylen/scrum-poker.git
cd scrum-poker/web && npm start
```

Or use the green **Code → Download ZIP** button on GitHub.

## License

MIT — see [LICENSE](LICENSE).