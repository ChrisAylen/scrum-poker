// Scrum Poker P2P — frontend.
//
// Fully serverless: signalling happens by copy/pasting compact WebRTC
// invite/answer codes. Once connected, peers talk directly over a
// WebRTC data channel (star topology: guests <-> host). All game logic
// runs in the Rust -> WebAssembly core (./pkg/scrum_poker_core.js).

import init, { WasmGame } from "./pkg/scrum_poker_core.js";

// Public STUN servers are used only to discover each peer's public
// address (standard WebRTC NAT traversal). No application server exists.
const ICE_CONFIG = {
  iceServers: [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ],
};

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L

// ---------------------------------------------------------------------------
// tiny DOM helpers
// ---------------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

function showScreen(id) {
  for (const s of document.querySelectorAll(".screen")) s.classList.add("hidden");
  $(`#screen-${id}`).classList.remove("hidden");
}

function randId(len = 12) {
  const b = new Uint8Array(len);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function roomCode() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return [...b].map((x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join("");
}

// ---------------------------------------------------------------------------
// signalling code (degenerate SDP packing)
// ---------------------------------------------------------------------------
const SIGNAL_PREFIX = "SCP1:";

function encodeSignal(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return SIGNAL_PREFIX + btoa(bin);
}

function decodeSignal(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith(SIGNAL_PREFIX)) throw new Error("not a Scrum Poker code");
  // Chat apps often wrap long lines; strip any whitespace inside the payload.
  const payload = trimmed.slice(SIGNAL_PREFIX.length).replace(/\s+/g, "");
  const bin = atob(payload);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const obj = JSON.parse(new TextDecoder().decode(bytes));
  if (!obj || !obj.sdp || !obj.sdp.type || !obj.sdp.sdp) {
    throw new Error("code is missing SDP data (truncated?)");
  }
  return obj;
}

// setRemoteDescription/setLocalDescription need {type, sdp} — not our wrapper.
function sdpInit(signal) {
  return { type: signal.sdp.type, sdp: signal.sdp.sdp };
}

function waitForIce(pc, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

// ---------------------------------------------------------------------------
// app state
// ---------------------------------------------------------------------------
let game = null; // WasmGame (wasm)
let myName = "";
let isHost = false;

// host side: guestKey -> { pc, dc, name }
const guestConns = new Map();
// host side: invites generated but not yet answered: guestKey -> { pc }
const pendingInvites = new Map();

// guest side
let hostDc = null;
let hostPc = null;

let chatEntries = []; // { who, text, sys? }

// ---------------------------------------------------------------------------
// wiring: host <-> guest data channel
// ---------------------------------------------------------------------------
function flushOutbox() {
  if (!game) return;
  for (const text of game.drainOutbox()) {
    const msg = JSON.parse(text);
    if (isHost) {
      // Sync / PeerLeft broadcast to every open channel.
      for (const [, g] of guestConns) {
        if (g.dc.readyState === "open") g.dc.send(text);
      }
    } else if (hostDc && hostDc.readyState === "open") {
      hostDc.send(text);
    }
  }
  render();
}

function onGuestData(hostKey, ev) {
  let msg;
  try {
    msg = JSON.parse(ev.data);
  } catch {
    return;
  }
  if (msg.t === "hello") {
    const g = guestConns.get(hostKey);
    if (g) g.name = msg.name;
    renderGuestList();
  }
  if (msg.t === "chat") {
    addChat(msg.from, msg.text);
    // relay to other guests
    for (const [key, g] of guestConns) {
      if (key !== hostKey && g.dc.readyState === "open") g.dc.send(ev.data);
    }
    return;
  }
  try {
    game.applyMessageFrom(hostKey, ev.data);
  } catch (e) {
    console.warn("bad message", e);
  }
  flushOutbox();
}

function hostSetupChannel(key, dc) {
  dc.onopen = () => {
    renderGuestList();
  };
  dc.onmessage = (ev) => onGuestData(key, ev);
  dc.onclose = () => {
    const g = guestConns.get(key);
    const name = g ? g.name : "player";
    guestConns.delete(key);
    try {
      game.removePlayer(key);
    } catch { /* ignore */ }
    addChat(null, `${name} left`);
    flushOutbox();
    renderGuestList();
  };
  guestConns.set(key, { pc: null, dc, name: "?" });
}

function guestSetupChannel(dc) {
  hostDc = dc;
  dc.onopen = () => {
    $("#guest-status").textContent = "Connected! Waiting for room state…";
    dc.send(JSON.stringify({ t: "hello", name: myName }));
  };
  dc.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.t === "sync") {
      try {
        game.applyMessage(ev.data);
      } catch (e) {
        console.warn("bad sync", e);
      }
      flushOutbox();
      enterGameScreen();
      render();
    } else if (msg.t === "chat") {
      addChat(msg.from, msg.text);
    } else if (msg.t === "peer_left") {
      // informational only
    }
  };
  dc.onclose = () => {
    addChat(null, "Lost connection to the host");
    $("#guest-status").textContent = "Connection lost.";
  };
}

// ---------------------------------------------------------------------------
// host actions
// ---------------------------------------------------------------------------
async function createInvite() {
  const key = randId(8);
  const pc = new RTCPeerConnection(ICE_CONFIG);
  const dc = pc.createDataChannel("poker", { ordered: true });
  hostSetupChannel(key, dc);
  const g = guestConns.get(key);
  g.pc = pc;
  pendingInvites.set(key, { pc });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitForIce(pc);
  pendingInvites.get(key).sdp = pc.localDescription;

  $("#invite-out").classList.remove("hidden");
  $("#answer-in").classList.remove("hidden");
  $("#invite-code").value = encodeSignal({ t: "offer", sdp: pc.localDescription });
  renderGuestList();
}

async function acceptAnswer() {
  const text = $("#answer-code").value.trim();
  if (!text) return;
  let signal;
  try {
    signal = decodeSignal(text);
  } catch (e) {
    alert("Could not read that code: " + e.message);
    return;
  }
  if (signal.t !== "answer") {
    alert("That is an invite code, not an answer code. Ask the player for their answer code.");
    return;
  }
  for (const [key, inv] of pendingInvites) {
    try {
      await inv.pc.setRemoteDescription(sdpInit(signal));
      pendingInvites.delete(key);
      $("#answer-code").value = "";
      renderGuestList();
      return;
    } catch {
      /* try next pending invite */
    }
  }
  alert("No pending invite matches that answer code. Generate a fresh invite code and try again.");
}

function renderGuestList() {
  const ul = $("#guest-list");
  ul.textContent = "";
  for (const [key, g] of guestConns) {
    const li = el("li");
    const left = el("span");
    const dot = el("span", "dot " + (g.dc.readyState === "open" ? "on" : "off"));
    left.append(dot, document.createTextNode(g.name || "connecting…"));
    const right = el("span", "muted", g.dc.readyState);
    li.append(left, right);
    ul.append(li);
  }
  if (guestConns.size === 0) {
    ul.append(el("li", "muted", "No players yet — share an invite code."));
  }
}

// ---------------------------------------------------------------------------
// guest actions
// ---------------------------------------------------------------------------
async function guestAcceptInvite() {
  const text = $("#guest-invite").value.trim();
  if (!text) return;
  let signal;
  try {
    signal = decodeSignal(text);
  } catch (e) {
    alert("Could not read that code: " + e.message);
    return;
  }
  if (signal.t !== "offer") {
    alert("That is an answer code, not an invite code. Ask the host for an invite code.");
    return;
  }
  try {
    hostPc = new RTCPeerConnection(ICE_CONFIG);
    hostPc.ondatachannel = (ev) => guestSetupChannel(ev.channel);
    await hostPc.setRemoteDescription(sdpInit(signal));
    const answer = await hostPc.createAnswer();
    await hostPc.setLocalDescription(answer);
    await waitForIce(hostPc);
    $("#guest-answer-out").classList.remove("hidden");
    $("#guest-answer").value = encodeSignal({ t: "answer", sdp: hostPc.localDescription });
    $("#guest-status").textContent = "Answer generated — send it back to the host.";
  } catch (e) {
    console.error(e);
    alert("Could not use that invite code: " + e.message);
  }
}

// ---------------------------------------------------------------------------
// game screen
// ---------------------------------------------------------------------------
function enterGameScreen() {
  showScreen("game");
  $("#game-room").textContent = roomLabel();
}

function roomLabel() {
  const s = JSON.parse(game.stateJson());
  return s.room_code || "—";
}

function addChat(who, text, sys = false) {
  chatEntries.push({ who, text, sys });
  const log = $("#chat-log");
  const li = el("li", sys ? "sys" : "");
  if (!sys) {
    li.append(el("span", "who", who + ":"), document.createTextNode(text));
  } else {
    li.textContent = text;
  }
  log.append(li);
  log.scrollTop = log.scrollHeight;
}

function render() {
  if (!game) return;
  const state = JSON.parse(game.stateJson());
  const tally = JSON.parse(game.tallyJson());
  const phase = game.phase();
  const host = game.isHost();

  // phase badge
  const badge = $("#phase-badge");
  badge.textContent = phase;
  badge.className = "phase " + phase;
  $("#game-room").textContent = state.room_code || "—";

  // story
  const storyInput = $("#story");
  const storyView = $("#story-view");
  if (host) {
    storyInput.disabled = false;
    storyInput.value = state.story;
    storyInput.classList.remove("hidden");
    storyView.classList.add("hidden");
  } else {
    storyInput.classList.add("hidden");
    storyView.classList.remove("hidden");
    storyView.textContent = state.story || "(no story set yet)";
  }

  // players
  const ul = $("#players");
  ul.textContent = "";
  let votedCount = 0;
  for (const [peerId, p] of Object.entries(state.players)) {
    const li = el("li");
    li.append(el("span", "p-name", p.name + (p.is_self ? " (you)" : "")));
    if (p.is_host) li.append(el("span", "host-tag", "HOST"));
    if (p.vote) votedCount++;
    li.append(
      el(
        "span",
        "p-vote" + (p.vote || phase !== "revealed" ? "" : " pending"),
        p.vote ? p.vote : "·"
      )
    );
    ul.append(li);
  }
  $("#voted-count").textContent =
    phase === "voting" ? `(${votedCount}/${Object.keys(state.players).length} voted)` : "";

  // deck / voting
  const deck = $("#deck");
  deck.textContent = "";
  const deckValues = JSON.parse(game.deckJson());
  const self = state.players[state.local_peer_id];
  const canVote = phase === "voting";
  for (const v of deckValues) {
    const b = el("button", v === self?.vote ? "selected" : "", v);
    b.disabled = !canVote;
    b.addEventListener("click", () => doVote(v));
    deck.append(b);
  }
  $("#custom-vote").classList.toggle("hidden", !game.allowCustom() || !canVote);
  $("#vote-title").textContent =
    phase === "voting"
      ? self?.vote
        ? `Your vote: ${self.vote} (tap to change)`
        : "Pick your vote"
      : phase === "revealed"
        ? "Votes are revealed"
        : "Waiting for the host to start a round";
  $("#vote-status").textContent =
    phase === "voting" && state.all_voted ? "Everyone has voted — host can reveal!" : "";

  // tally
  const tallyCard = $("#tally-card");
  tallyCard.classList.toggle("hidden", phase !== "revealed");
  if (phase === "revealed") {
    const fmt = (x) => (x === null || x === undefined ? "—" : Number.isInteger(x) ? x : x.toFixed(1));
    const stats = $("#tally-stats");
    stats.textContent = "";
    for (const [k, v] of [
      ["average", fmt(tally.average)],
      ["median", fmt(tally.median)],
      ["min", fmt(tally.min)],
      ["max", fmt(tally.max)],
      ["voted", `${tally.voted}/${tally.count}`],
    ]) {
      const s = el("div", "stat");
      s.append(el("div", "v", String(v)), el("div", "k", k));
      stats.append(s);
    }
    const dist = $("#tally-dist");
    dist.textContent = "";
    const maxCount = Math.max(1, ...Object.values(tally.distribution));
    for (const [value, count] of Object.entries(tally.distribution)) {
      const row = el(
        "div",
        "dist-row" + (tally.outliers.includes(value) ? " outlier" : "")
      );
      row.append(el("span", "val", value));
      const wrap = el("span", "bar-wrap");
      const fill = el("span", "bar-fill");
      fill.style.width = `${(count / maxCount) * 100}%`;
      wrap.append(fill);
      row.append(wrap, el("span", "muted", `×${count}`));
      dist.append(row);
    }
  }

  // host controls
  $("#host-controls").classList.toggle("hidden", !host);
  if (host) {
    $("#btn-start").classList.toggle("hidden", phase !== "setup");
    $("#btn-reveal").classList.toggle("hidden", phase !== "voting");
    $("#btn-next").classList.toggle("hidden", phase !== "revealed");
    $("#btn-setup").classList.toggle("hidden", phase === "setup");
    $("#deck-input").value = deckValues.join(", ");
    $("#deck-custom").checked = game.allowCustom();
    $("#btn-reveal").disabled = !state.all_voted && votedCount === 0;
  }
}

function doVote(v) {
  try {
    game.vote(v);
  } catch (e) {
    alert(String(e));
    return;
  }
  flushOutbox();
}

// ---------------------------------------------------------------------------
// boot & event wiring
// ---------------------------------------------------------------------------
async function boot() {
  await init(new URL("./pkg/scrum_poker_core_bg.wasm", import.meta.url));

  // home
  $("#btn-create").addEventListener("click", () => {
    myName = $("#player-name").value.trim() || "Player";
    isHost = true;
    game = new WasmGame(roomCode(), randId(), myName);
    $("#connect-title").textContent = "Hosting";
    $("#connect-room").textContent = game.stateJson() && JSON.parse(game.stateJson()).room_code;
    $("#host-connect").classList.remove("hidden");
    $("#guest-connect").classList.add("hidden");
    showScreen("connect");
    renderGuestList();
  });

  $("#btn-join").addEventListener("click", () => {
    myName = $("#player-name").value.trim() || "Player";
    isHost = false;
    game = WasmGame.newGuest(randId(), myName);
    $("#connect-title").textContent = "Joining";
    $("#connect-room").textContent = $("#join-code").value.trim().toUpperCase() || "—";
    $("#host-connect").classList.add("hidden");
    $("#guest-connect").classList.remove("hidden");
    showScreen("connect");
  });

  // back buttons -> fresh start
  for (const b of document.querySelectorAll("[data-back]")) {
    b.addEventListener("click", () => location.reload());
  }

  // copy buttons
  for (const b of document.querySelectorAll("[data-copy]")) {
    b.addEventListener("click", async () => {
      const ta = $("#" + b.dataset.copy);
      ta.select();
      try {
        await navigator.clipboard.writeText(ta.value);
        b.textContent = "Copied!";
        setTimeout(() => (b.textContent = "Copy"), 1200);
      } catch {
        document.execCommand("copy");
      }
    });
  }

  // host connect
  $("#btn-new-invite").addEventListener("click", () => createInvite().catch(console.error));
  $("#btn-connect-answer").addEventListener("click", () => acceptAnswer().catch(console.error));

  // guest connect
  $("#btn-guest-answer").addEventListener("click", () => guestAcceptInvite().catch(console.error));

  // game: story (host)
  $("#story").addEventListener("change", () => {
    try {
      game.setStory($("#story").value);
      flushOutbox();
    } catch (e) {
      alert(String(e));
    }
  });

  // game: custom vote
  $("#btn-custom-vote").addEventListener("click", () => {
    const v = $("#custom-value").value.trim();
    if (v) doVote(v);
  });

  // game: host controls
  $("#btn-start").addEventListener("click", () => { try { game.startVoting(); } catch (e) { alert(String(e)); } flushOutbox(); });
  $("#btn-reveal").addEventListener("click", () => { try { game.reveal(); } catch (e) { alert(String(e)); } flushOutbox(); });
  $("#btn-next").addEventListener("click", () => { try { game.nextRound(); } catch (e) { alert(String(e)); } flushOutbox(); });
  $("#btn-setup").addEventListener("click", () => { try { game.backToSetup(); } catch (e) { alert(String(e)); } flushOutbox(); });
  $("#btn-deck").addEventListener("click", () => {
    const deck = $("#deck-input").value.split(",").map((s) => s.trim()).filter(Boolean);
    try {
      game.setDeck(JSON.stringify(deck), $("#deck-custom").checked);
      flushOutbox();
    } catch (e) {
      alert(String(e));
    }
  });

  // chat
  $("#chat-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const input = $("#chat-input");
    const text = input.value.trim();
    if (!text || !game) return;
    input.value = "";
    const payload = game.chatMessage(text);
    addChat(myName, text);
    if (isHost) {
      for (const [, g] of guestConns) {
        if (g.dc.readyState === "open") g.dc.send(payload);
      }
    } else if (hostDc && hostDc.readyState === "open") {
      hostDc.send(payload);
    }
  });

  // keepalives
  setInterval(() => {
    const ping = JSON.stringify({ t: "ping" });
    if (isHost) {
      for (const [, g] of guestConns) {
        if (g.dc.readyState === "open") g.dc.send(ping);
      }
    } else if (hostDc && hostDc.readyState === "open") {
      hostDc.send(ping);
    }
  }, 15000);

  showScreen("home");
}

boot().catch((e) => {
  console.error(e);
  document.body.insertAdjacentHTML(
    "beforeend",
    `<pre style="color:#ff6b6b;padding:20px">Failed to start: ${e.message || e}\n\nServe this folder over HTTP (e.g. \`python3 -m http.server\`) — WASM modules cannot load from file:// URLs.</pre>`
  );
});