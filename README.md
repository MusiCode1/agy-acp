# agy-acp

A first-party adapter for the **Antigravity (`agy`) CLI**.

It exposes an `AgySession` that drives `agy` and maps its native
**Connect-RPC over HTTPS** protocol into a small, provider-agnostic **event
contract** (`ProviderEvent`, `ProviderCapabilities`, `Usage`, …) — the same
canonical shape used to normalize other coding agents (Claude Code, Codex, …).

> **What this is:** a `ProviderSession` implementation + a spawn/HTTP transport
> for `agy`.
> **What this is *not* (yet):** a stdio Agent-Client-Protocol *server* binary. It
> speaks the canonical in-process contract, not ACP-over-stdio. A thin ACP
> front-end can be layered on top of `AgySession`.

## How it works

`agy` does **not** speak ACP. When launched with `--log-file`, it starts an HTTPS
server on a random port (self-signed cert) and speaks Connect-RPC to
`/exa.language_server_pb.LanguageServerService`. This adapter:

```
AgySession                     ← canonical ProviderSession (owns cascadeId + turn state)
  └─ frameToEvent (pure)       ← maps CascadeStateUpdate frames → ProviderEvent[]
  └─ ProtocolTransport
       ├─ AgyHttpTransport     ← spawn(agy --log-file) → discover port → StartCascade
       │                          → StreamAgentStateUpdates (Connect-RPC envelopes)
       └─ AgyReplayTransport   ← deterministic replay of captured frames (tests)
```

Key protocol facts (empirically verified against real frames):

- Every streamed frame is wrapped as `{"update": <CascadeStateUpdate>}` — the
  transport unwraps it once; consumers see the inner object.
- `StreamAgentStateUpdates` must be opened **before** the first
  `SendUserCascadeMessage`.
- `StartCascade` **requires** a `requestedModel`, otherwise the executor errors on
  the first message.
- `turn.end` is derived from `fullyIdle`, but the very first frame carries
  `fullyIdle: true` *before* any prompt — so the session guards on an
  in-progress turn.

## Install

```bash
npm install agy-acp   # or: pnpm add agy-acp / bun add agy-acp
```

Requires Node ≥ 20 and the `agy` CLI on `PATH`.

## Usage

```ts
import { AgySession, AgyTransportProvider } from "agy-acp";

const session = new AgySession({
  transportProvider: new AgyTransportProvider({ model: "MODEL_PLACEHOLDER_M132" }),
});

session.onEvent((e) => {
  if (e.type === "message.delta") process.stdout.write(e.text);
  if (e.type === "turn.end") console.log("\n[done]", e.stopReason);
});

await session.start();
await session.sendPrompt("Explain this repository.");
```

### Deterministic replay (tests)

```ts
import { AgySession, AgyReplayTransportProvider } from "agy-acp";

const session = new AgySession({
  transportProvider: new AgyReplayTransportProvider({ capturePath: "./frames.jsonl" }),
});
```

## The vendored contract

The canonical event types live in [`src/contract.ts`](./src/contract.ts). They are
**vendored** (copied) into this repository so it builds standalone — the adapter
depends on these types at compile time only (all `import type`), with **zero
runtime dependency**. The upstream source of truth for the contract lives in the
`provider-abstraction` project.

## Status

MVP capabilities: streaming text, usage, cancel, clean process teardown.
Not yet implemented (see `AGY_CAPABILITIES`): permissions, resume, list/delete,
images, tools, MCP, `setConfigOption`.

## License

MIT
