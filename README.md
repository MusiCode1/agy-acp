# agy-acp

A first-party adapter for the **Antigravity (`agy`) CLI**.

It exposes an `AgySession` that drives `agy` and maps its native
**Connect-RPC over HTTPS** protocol into a small, provider-agnostic **event
contract** (`ProviderEvent`, `ProviderCapabilities`, `Usage`, …) — the same
canonical shape used to normalize other coding agents (Claude Code, Codex, …).

The package also includes an experimental ACP v1 stdio command for a synthetic
shared hub. Antigravity provides its own ACP v1 server through `agy acp`. The
official server uses `--process-per-session` for HTTP MCP servers supplied by
the ACP client.

## How the library adapter works

When launched with `--log-file`, `agy` starts an HTTPS server on a random port
and speaks Connect-RPC to `/exa.language_server_pb.LanguageServerService`.
The library adapter uses that transport:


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

## Experimental shared hub (ACP over WebSocket fixture)

The experimental ACP agent serves multiple sessions over one WebSocket
connection to a local synthetic hub. The fixture negotiates the
`agy-acp-fixture-v1` WebSocket subprotocol. The command is disabled for general live
`agy --hub` pending an independent check of session isolation and permissions.

The test suite starts the loopback fixture and launches the built stdio command
with `--synthetic-hub` and the fixture URL. Running
`agy-acp-shared-hub` directly requires a running fixture.
The command rejects general live mode before connecting.

Operator-only loopback text probe (no MCP, no synthetic permissions):

```bash
# Launch the probe with the control value you generated for your own test hub.
# Supply it in ANTIGRAVITY_SERVER_CSRF_TOKEN through the test launcher.
export AGY_ACP_LIVE_MODEL=MODEL_PLACEHOLDER_M532
export AGY_ACP_LIVE_WORKSPACE_ROOT=/absolute/path/to/isolated/test/workspaces
agy-acp-shared-hub --live-text-probe --hub-port=PORT
```

The probe accepts existing child workspaces of the supplied test root.

An experimental HTTP MCP acceptance run uses `--live-mcp-probe` in place of
`--live-text-probe`. Set `AGY_ACP_LIVE_MCP_CONFIG_ROOT` to a separate private
directory owned by the operator. The probe uses a dedicated test hub, scratch
workspaces without MCP configuration, and operator-owned loopback HTTP MCP
fixtures. The client supplies HTTP fixtures via `session/new.mcpServers`.
This mode advertises HTTP only and stays behind explicit opt-in pending
independent acceptance. For general HTTP MCP use, the verified comparison path
is `agy acp --process-per-session`.

### Verify (Node 22)

```bash
node --version
npm run verify
```

ACP coverage in harness: two sessions on one WS client, spawn stdio acceptance, disconnect mid-turn + resubscribe, synthetic `session/request_permission`, close/idempotency, unsupported content rejection.

## Status

**Library adapter** (`AgySession` / HTTP per-process): MVP capabilities — streaming text, usage, cancel, clean process teardown.

**Shared hub adapter**: synthetic harness and explicit loopback text probe. Live MCP enforcement is pending verification.

See `AGY_CAPABILITIES` for the library adapter’s capabilities.

## License

MIT
