//! Scrum Poker core logic, compiled to WebAssembly.
//!
//! Responsibilities:
//! * the game state machine (setup -> voting -> revealed -> voting ...)
//! * the wire protocol (JSON messages exchanged over the P2P data channel)
//! * vote tallying (average, median, distribution, outliers)
//!
//! Topology is a star: guests connect only to the host. The host owns the
//! authoritative `GameState`; guests adopt it via `Sync` messages.
//!
//! All randomness and I/O live in the host (JS) layer; this crate is pure
//! logic, deterministic and fully unit-testable.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Fibonacci planning poker deck used by default.
pub const FIBONACCI_DECK: [&str; 9] = ["0", "1", "2", "3", "5", "8", "13", "21", "?"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Setup,
    Voting,
    Revealed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayerState {
    pub name: String,
    /// Vote as sent over the wire; `None` while the player has not voted.
    pub vote: Option<String>,
    /// True for the peer that created the room.
    pub is_host: bool,
    /// True when this player is the local user (set by the JS layer).
    pub is_self: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tally {
    pub count: usize,
    pub voted: usize,
    pub average: Option<f64>,
    pub median: Option<f64>,
    pub min: Option<i64>,
    pub max: Option<i64>,
    /// value -> number of votes
    pub distribution: BTreeMap<String, usize>,
    /// Values far from the median.
    pub outliers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameState {
    pub room_code: String,
    pub phase: Phase,
    pub story: String,
    pub deck: Vec<String>,
    pub allow_custom: bool,
    /// peer id -> player
    pub players: BTreeMap<String, PlayerState>,
    pub local_peer_id: String,
    /// True once every player has voted.
    pub all_voted: bool,
}

impl GameState {
    pub fn new(room_code: String, local_peer_id: String, name: String, is_host: bool) -> Self {
        let mut players = BTreeMap::new();
        players.insert(
            local_peer_id.clone(),
            PlayerState {
                name,
                vote: None,
                is_host,
                is_self: true,
            },
        );
        Self {
            room_code,
            phase: Phase::Setup,
            story: String::new(),
            deck: FIBONACCI_DECK.iter().map(|s| s.to_string()).collect(),
            allow_custom: true,
            players,
            local_peer_id,
            all_voted: false,
        }
    }

    pub fn self_player(&self) -> Option<&PlayerState> {
        self.players.get(&self.local_peer_id)
    }

    pub fn add_player(&mut self, peer_id: String, name: String) {
        if self.players.contains_key(&peer_id) {
            return;
        }
        self.players.insert(
            peer_id,
            PlayerState {
                name,
                vote: None,
                is_host: false,
                is_self: false,
            },
        );
        self.recompute_all_voted();
    }

    pub fn remove_player(&mut self, peer_id: &str) {
        self.players.remove(peer_id);
        self.recompute_all_voted();
    }

    pub fn set_name(&mut self, peer_id: &str, name: String) {
        if let Some(p) = self.players.get_mut(peer_id) {
            p.name = name;
        }
    }

    /// Validate and record a vote.
    pub fn set_vote(&mut self, peer_id: &str, vote: String) -> Result<(), String> {
        if self.phase != Phase::Voting {
            return Err("not currently voting".into());
        }
        let player = self
            .players
            .get_mut(peer_id)
            .ok_or_else(|| "unknown player".to_string())?;
        let normalised = vote.trim().to_string();
        if normalised.is_empty() {
            return Err("empty vote".into());
        }
        let in_deck = self.deck.iter().any(|d| d == &normalised);
        if !in_deck && !self.allow_custom {
            return Err(format!("{} is not in the deck", normalised));
        }
        player.vote = Some(normalised);
        self.recompute_all_voted();
        Ok(())
    }

    pub fn clear_votes(&mut self) {
        for p in self.players.values_mut() {
            p.vote = None;
        }
        self.all_voted = false;
    }

    pub fn start_voting(&mut self) {
        self.clear_votes();
        self.phase = Phase::Voting;
    }

    pub fn reveal(&mut self) {
        self.phase = Phase::Revealed;
    }

    pub fn next_round(&mut self) {
        self.clear_votes();
        self.phase = Phase::Voting;
    }

    pub fn set_story(&mut self, story: String) {
        self.story = story;
    }

    pub fn set_deck(&mut self, deck: Vec<String>, allow_custom: bool) {
        if !deck.is_empty() {
            self.deck = deck;
            self.allow_custom = allow_custom;
        }
    }

    fn recompute_all_voted(&mut self) {
        self.all_voted =
            !self.players.is_empty() && self.players.values().all(|p| p.vote.is_some());
    }

    pub fn tally(&self) -> Tally {
        let mut numeric: Vec<i64> = Vec::new();
        let mut distribution: BTreeMap<String, usize> = BTreeMap::new();
        let mut voted = 0usize;

        for p in self.players.values() {
            if let Some(v) = &p.vote {
                voted += 1;
                *distribution.entry(v.clone()).or_insert(0) += 1;
                if let Ok(n) = v.parse::<i64>() {
                    numeric.push(n);
                }
            }
        }

        let count = self.players.len();
        let mut nums_sorted = numeric.clone();
        nums_sorted.sort_unstable();

        let average = if numeric.is_empty() {
            None
        } else {
            Some(numeric.iter().sum::<i64>() as f64 / numeric.len() as f64)
        };

        let median = match nums_sorted.len() {
            0 => None,
            1 => Some(nums_sorted[0] as f64),
            n => {
                let mid = n / 2;
                if n % 2 == 0 {
                    Some((nums_sorted[mid - 1] + nums_sorted[mid]) as f64 / 2.0)
                } else {
                    Some(nums_sorted[mid] as f64)
                }
            }
        };

        let outliers = match median {
            Some(m) => nums_sorted
                .iter()
                .filter(|n| (**n as f64 - m).abs() > m.abs().max(1.0) * 2.0)
                .map(|n| n.to_string())
                .collect(),
            None => Vec::new(),
        };

        Tally {
            count,
            voted,
            average,
            median,
            min: nums_sorted.first().copied(),
            max: nums_sorted.last().copied(),
            distribution,
            outliers,
        }
    }
}

// ---------------------------------------------------------------------------
// Wire protocol
// ---------------------------------------------------------------------------

/// Messages exchanged over the WebRTC data channels (star topology:
/// guest <-> host only).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Message {
    /// Guest -> host: introduce myself.
    Hello { name: String },
    /// Host -> guest: full authoritative state.
    Sync { state: GameState },
    /// Guest -> host: I voted.
    Vote { vote: String },
    /// Guest -> host: rename me.
    Rename { name: String },
    /// Host -> guest: a player left.
    PeerLeft { peer_id: String },
    /// Any -> any: keepalive.
    Ping,
}

impl Message {
    pub fn encode(&self) -> String {
        serde_json::to_string(self).expect("serialize message")
    }

    pub fn decode(text: &str) -> Result<Message, String> {
        serde_json::from_str(text).map_err(|e| e.to_string())
    }
}

// ---------------------------------------------------------------------------
// wasm-bindgen exports
// ---------------------------------------------------------------------------

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct WasmGame {
    state: GameState,
    /// Outgoing messages queued for the JS layer to flush to peers.
    outbox: Vec<Message>,
}

#[wasm_bindgen]
impl WasmGame {
    /// Create a new game as the host.
    #[wasm_bindgen(constructor)]
    pub fn new(room_code: String, local_peer_id: String, player_name: String) -> WasmGame {
        WasmGame {
            state: GameState::new(room_code, local_peer_id, player_name, true),
            outbox: Vec::new(),
        }
    }

    /// Join an existing game as a guest. The authoritative state arrives
    /// later via a Sync message from the host.
    #[wasm_bindgen(js_name = newGuest)]
    pub fn new_guest(local_peer_id: String, player_name: String) -> WasmGame {
        WasmGame {
            state: GameState::new(String::new(), local_peer_id, player_name, false),
            outbox: Vec::new(),
        }
    }

    /// Apply an incoming broadcast message (guest side: Sync; host ignores).
    #[wasm_bindgen(js_name = applyMessage)]
    pub fn apply_message(&mut self, text: &str) -> Result<(), JsValue> {
        let msg = Message::decode(text).map_err(|e| JsValue::from_str(&e))?;
        match msg {
            Message::Sync { state } if !self.is_host() => {
                let local = self.state.local_peer_id.clone();
                self.state = state;
                self.state.local_peer_id = local.clone();
                if let Some(p) = self.state.players.get_mut(&local) {
                    p.is_self = true;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// Apply an incoming message from a specific peer (host side).
    /// `peer_id` is the RTCDataConnection's id, known out-of-band.
    #[wasm_bindgen(js_name = applyMessageFrom)]
    pub fn apply_message_from(&mut self, peer_id: &str, text: &str) -> Result<(), JsValue> {
        if !self.is_host() {
            return Err(JsValue::from_str("host-only"));
        }
        let msg = Message::decode(text).map_err(|e| JsValue::from_str(&e.to_string()))?;
        match msg {
            Message::Hello { name } => {
                let name = name.trim().to_string();
                self.state.add_player(peer_id.to_string(), name);
                self.queue_sync();
            }
            Message::Vote { vote } => {
                self.state.set_vote(peer_id, vote)?;
                self.queue_sync();
            }
            Message::Rename { name } => {
                self.state.set_name(peer_id, name.trim().to_string());
                self.queue_sync();
            }
            Message::PeerLeft { peer_id: pid } => {
                self.state.remove_player(&pid);
                self.queue_sync();
            }
            _ => {}
        }
        Ok(())
    }

    /// The local player votes.
    #[wasm_bindgen]
    pub fn vote(&mut self, vote: String) -> Result<(), JsValue> {
        let peer = self.state.local_peer_id.clone();
        self.state.set_vote(&peer, vote.clone())?;
        if self.is_host() {
            self.queue_sync();
        } else {
            self.outbox.push(Message::Vote {
                vote: vote.trim().to_string(),
            });
        }
        Ok(())
    }

    /// Local player changes their display name.
    #[wasm_bindgen]
    pub fn rename(&mut self, name: String) {
        let name = name.trim().to_string();
        let peer = self.state.local_peer_id.clone();
        self.state.set_name(&peer, name.clone());
        if self.is_host() {
            self.queue_sync();
        } else {
            self.outbox.push(Message::Rename { name });
        }
    }

    /// Host-only: start a voting round.
    #[wasm_bindgen(js_name = startVoting)]
    pub fn start_voting(&mut self) -> Result<(), JsValue> {
        self.ensure_host()?;
        self.state.start_voting();
        self.queue_sync();
        Ok(())
    }

    /// Host-only: reveal votes.
    #[wasm_bindgen]
    pub fn reveal(&mut self) -> Result<(), JsValue> {
        self.ensure_host()?;
        self.state.reveal();
        self.queue_sync();
        Ok(())
    }

    /// Host-only: next voting round (keeps players, clears votes).
    #[wasm_bindgen(js_name = nextRound)]
    pub fn next_round(&mut self) -> Result<(), JsValue> {
        self.ensure_host()?;
        self.state.next_round();
        self.queue_sync();
        Ok(())
    }

    /// Host-only: back to setup.
    #[wasm_bindgen(js_name = backToSetup)]
    pub fn back_to_setup(&mut self) -> Result<(), JsValue> {
        self.ensure_host()?;
        self.state.phase = Phase::Setup;
        self.state.clear_votes();
        self.queue_sync();
        Ok(())
    }

    /// Host-only: set the story being estimated.
    #[wasm_bindgen(js_name = setStory)]
    pub fn set_story(&mut self, story: String) -> Result<(), JsValue> {
        self.ensure_host()?;
        self.state.set_story(story);
        self.queue_sync();
        Ok(())
    }

    /// Host-only: change the deck (JSON array of strings).
    #[wasm_bindgen(js_name = setDeck)]
    pub fn set_deck(&mut self, deck_json: &str, allow_custom: bool) -> Result<(), JsValue> {
        self.ensure_host()?;
        let deck: Vec<String> =
            serde_json::from_str(deck_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.state.set_deck(deck, allow_custom);
        self.queue_sync();
        Ok(())
    }

    /// Host-only: drop a disconnected player.
    #[wasm_bindgen(js_name = removePlayer)]
    pub fn remove_player(&mut self, peer_id: String) -> Result<(), JsValue> {
        self.ensure_host()?;
        self.state.remove_player(&peer_id);
        self.outbox.push(Message::PeerLeft { peer_id });
        self.queue_sync();
        Ok(())
    }

    /// Build a chat message JSON (chat bypasses the state machine; the JS
    /// layer displays locally and the host relays raw text to other guests).
    #[wasm_bindgen(js_name = chatMessage)]
    pub fn chat_message(&self, text: &str) -> String {
        #[derive(Serialize)]
        struct ChatMsg<'a> {
            t: &'static str,
            from: &'a str,
            text: &'a str,
        }
        let from = self
            .state
            .self_player()
            .map(|p| p.name.as_str())
            .unwrap_or("?");
        serde_json::to_string(&ChatMsg {
            t: "chat",
            from,
            text,
        })
        .expect("serialize chat")
    }

    /// Drain queued outgoing messages. The JS layer sends each one.
    #[wasm_bindgen(js_name = drainOutbox)]
    pub fn drain_outbox(&mut self) -> Vec<String> {
        self.outbox.drain(..).map(|m| m.encode()).collect()
    }

    /// Full state as JSON (for the UI and for host Sync).
    #[wasm_bindgen(js_name = stateJson)]
    pub fn state_json(&self) -> String {
        serde_json::to_string(&self.state).expect("serialize state")
    }

    /// Tally as JSON.
    #[wasm_bindgen(js_name = tallyJson)]
    pub fn tally_json(&self) -> String {
        serde_json::to_string(&self.state.tally()).expect("serialize tally")
    }

    /// True when the local peer is the room host.
    #[wasm_bindgen(js_name = isHost)]
    pub fn is_host(&self) -> bool {
        self.state
            .self_player()
            .map(|p| p.is_host)
            .unwrap_or(false)
    }

    /// Current phase: "setup" | "voting" | "revealed".
    #[wasm_bindgen]
    pub fn phase(&self) -> String {
        match self.state.phase {
            Phase::Setup => "setup",
            Phase::Voting => "voting",
            Phase::Revealed => "revealed",
        }
        .to_string()
    }

    /// Deck as a JSON array.
    #[wasm_bindgen(js_name = deckJson)]
    pub fn deck_json(&self) -> String {
        serde_json::to_string(&self.state.deck).expect("serialize deck")
    }

    /// Whether the local player may submit custom (non-deck) votes.
    #[wasm_bindgen]
    pub fn allow_custom(&self) -> bool {
        self.state.allow_custom
    }

    fn ensure_host(&self) -> Result<(), JsValue> {
        if self.is_host() {
            Ok(())
        } else {
            Err(JsValue::from_str("host-only action"))
        }
    }

    fn queue_sync(&mut self) {
        if self.is_host() {
            let state = self.state.clone();
            self.outbox.push(Message::Sync { state });
        }
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn game() -> GameState {
        GameState::new("ABC123".into(), "host".into(), "Host".into(), true)
    }

    #[test]
    fn vote_validation() {
        let mut g = game();
        assert!(g.set_vote("host", "5".into()).is_err()); // not voting yet
        g.start_voting();
        assert!(g.set_vote("host", "".into()).is_err());
        assert!(g.set_vote("nobody", "5".into()).is_err());
        assert!(g.set_vote("host", "5".into()).is_ok());
        assert_eq!(g.self_player().unwrap().vote.as_deref(), Some("5"));
    }

    #[test]
    fn tally_math() {
        let mut g = game();
        g.add_player("p1".into(), "A".into());
        g.add_player("p2".into(), "B".into());
        g.start_voting();
        g.set_vote("host", "2".into()).unwrap();
        g.set_vote("p1", "3".into()).unwrap();
        g.set_vote("p2", "5".into()).unwrap();
        let t = g.tally();
        assert_eq!(t.count, 3);
        assert_eq!(t.voted, 3);
        assert_eq!(t.average, Some(10.0 / 3.0));
        assert_eq!(t.median, Some(3.0));
        assert_eq!(t.min, Some(2));
        assert_eq!(t.max, Some(5));
        assert_eq!(t.distribution.get("3"), Some(&1));
        assert!(g.all_voted);
    }

    #[test]
    fn median_even() {
        let mut g = game();
        g.add_player("p1".into(), "A".into());
        g.start_voting();
        g.set_vote("host", "1".into()).unwrap();
        g.set_vote("p1", "2".into()).unwrap();
        assert_eq!(g.tally().median, Some(1.5));
    }

    #[test]
    fn outlier_detection() {
        let mut g = game();
        g.add_player("p1".into(), "A".into());
        g.add_player("p2".into(), "B".into());
        g.start_voting();
        g.set_vote("host", "2".into()).unwrap();
        g.set_vote("p1", "2".into()).unwrap();
        g.set_vote("p2", "21".into()).unwrap();
        let t = g.tally();
        assert_eq!(t.outliers, vec!["21".to_string()]);
    }

    #[test]
    fn custom_vote_rejected_when_deck_locked() {
        let mut g = game();
        g.set_deck(vec!["1".into(), "2".into()], false);
        g.start_voting();
        assert!(g.set_vote("host", "42".into()).is_err());
        assert!(g.set_vote("host", "1".into()).is_ok());
    }

    #[test]
    fn protocol_roundtrip() {
        let msgs = vec![
            Message::Hello {
                name: "chris".into(),
            },
            Message::Vote { vote: "13".into() },
            Message::Rename { name: "x".into() },
            Message::PeerLeft {
                peer_id: "p".into(),
            },
            Message::Ping,
        ];
        for m in msgs {
            let enc = m.encode();
            let dec = Message::decode(&enc).unwrap();
            assert!(format!("{:?}", dec).len() > 0);
        }
        assert!(Message::decode("not json").is_err());
    }

    #[test]
    fn sync_state_roundtrip() {
        let mut g = game();
        g.start_voting();
        g.set_vote("host", "8".into()).unwrap();
        let json = serde_json::to_string(&g).unwrap();
        let back: GameState = serde_json::from_str(&json).unwrap();
        assert_eq!(back.room_code, "ABC123");
        assert_eq!(back.self_player().unwrap().vote.as_deref(), Some("8"));
    }

    #[test]
    fn all_voted_requires_everyone() {
        let mut g = game();
        g.add_player("p1".into(), "A".into());
        g.start_voting();
        g.set_vote("host", "1".into()).unwrap();
        assert!(!g.all_voted);
        g.set_vote("p1", "1".into()).unwrap();
        assert!(g.all_voted);
    }
}