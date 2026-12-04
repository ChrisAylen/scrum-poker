/* tslint:disable */
/* eslint-disable */

export class WasmGame {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Whether the local player may submit custom (non-deck) votes.
     */
    allow_custom(): boolean;
    /**
     * Apply an incoming message from a specific peer (host side).
     * `peer_id` is the RTCDataConnection's id, known out-of-band.
     */
    applyMessageFrom(peer_id: string, text: string): void;
    /**
     * Apply an incoming broadcast message (guest side: Sync; host ignores).
     */
    applyMessage(text: string): void;
    /**
     * Host-only: back to setup.
     */
    backToSetup(): void;
    /**
     * Build a chat message JSON (chat bypasses the state machine; the JS
     * layer displays locally and the host relays raw text to other guests).
     */
    chatMessage(text: string): string;
    /**
     * Deck as a JSON array.
     */
    deckJson(): string;
    /**
     * Drain queued outgoing messages. The JS layer sends each one.
     */
    drainOutbox(): string[];
    /**
     * True when the local peer is the room host.
     */
    isHost(): boolean;
    /**
     * Join an existing game as a guest. The authoritative state arrives
     * later via a Sync message from the host.
     */
    static newGuest(local_peer_id: string, player_name: string): WasmGame;
    /**
     * Create a new game as the host.
     */
    constructor(room_code: string, local_peer_id: string, player_name: string);
    /**
     * Host-only: next voting round (keeps players, clears votes).
     */
    nextRound(): void;
    /**
     * Current phase: "setup" | "voting" | "revealed".
     */
    phase(): string;
    /**
     * Host-only: drop a disconnected player.
     */
    removePlayer(peer_id: string): void;
    /**
     * Local player changes their display name.
     */
    rename(name: string): void;
    /**
     * Host-only: reveal votes.
     */
    reveal(): void;
    /**
     * Host-only: change the deck (JSON array of strings).
     */
    setDeck(deck_json: string, allow_custom: boolean): void;
    /**
     * Host-only: set the story being estimated.
     */
    setStory(story: string): void;
    /**
     * Host-only: start a voting round.
     */
    startVoting(): void;
    /**
     * Full state as JSON (for the UI and for host Sync).
     */
    stateJson(): string;
    /**
     * Tally as JSON.
     */
    tallyJson(): string;
    /**
     * The local player votes.
     */
    vote(vote: string): void;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_wasmgame_free: (a: number, b: number) => void;
    readonly wasmgame_allow_custom: (a: number) => number;
    readonly wasmgame_applyMessage: (a: number, b: number, c: number) => [number, number];
    readonly wasmgame_applyMessageFrom: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly wasmgame_backToSetup: (a: number) => [number, number];
    readonly wasmgame_chatMessage: (a: number, b: number, c: number) => [number, number];
    readonly wasmgame_deckJson: (a: number) => [number, number];
    readonly wasmgame_drainOutbox: (a: number) => [number, number];
    readonly wasmgame_isHost: (a: number) => number;
    readonly wasmgame_new: (a: number, b: number, c: number, d: number, e: number, f: number) => number;
    readonly wasmgame_newGuest: (a: number, b: number, c: number, d: number) => number;
    readonly wasmgame_nextRound: (a: number) => [number, number];
    readonly wasmgame_phase: (a: number) => [number, number];
    readonly wasmgame_removePlayer: (a: number, b: number, c: number) => [number, number];
    readonly wasmgame_rename: (a: number, b: number, c: number) => void;
    readonly wasmgame_reveal: (a: number) => [number, number];
    readonly wasmgame_setDeck: (a: number, b: number, c: number, d: number) => [number, number];
    readonly wasmgame_setStory: (a: number, b: number, c: number) => [number, number];
    readonly wasmgame_startVoting: (a: number) => [number, number];
    readonly wasmgame_stateJson: (a: number) => [number, number];
    readonly wasmgame_tallyJson: (a: number) => [number, number];
    readonly wasmgame_vote: (a: number, b: number, c: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
