<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright © 2025-2026 Dankest, LLC -->

# XChain Platform Regtest Miner

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.2-blue" alt="Version">
  <img src="https://img.shields.io/badge/tests-1%2C590%2B%20passing-brightgreen" alt="Tests">
  <img src="https://img.shields.io/badge/node-%3E%3D22-green" alt="Node">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue" alt="License">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/coverage-unit%20%7C%20integration%20%7C%20e2e%20%7C%20smoke%20%7C%20boundary%20%7C%20security%20%7C%20fuzz%20%7C%20chaos%20%7C%20performance%20%7C%20mutation%20%7C%20regression-brightgreen" alt="Coverage">
</p>

Auto-mining service for XChain Platform regtest environments. Polls the mempool every 100 ms, batches transactions using an adaptive dual-timer system (30s max / 5s extension), and mines blocks via `generatetoaddress`. Exposes a JSON-RPC API for test orchestration including fund transfers, mempool stress testing, and runtime timer configuration.

## Features

- **Adaptive dual-timer mining:** 30-second max timer with 5-second extension on each new transaction, configurable at runtime via JSON-RPC
- **Automatic wallet management:** creates, loads, and funds a regtest wallet on startup; mines 101 bootstrap blocks on a fresh chain for coinbase maturity
- **JSON-RPC control API:** 15 endpoints (`ping`, `status`, `health`, `send_funds`, `fill_mempool`, `cancel_fill_mempool`, `pause_mining`, `continue_mining`, `set_mining_time`, `set_default_mining_time`, `set_mock_time`, `set_idle_mine_interval`, `generate_blocks`, `invalidate_block`, `reconsider_block`) for test orchestration
- **Mine-empty heartbeat:** mining is mempool-driven, so without it an idle chain never gains height; the service mines one empty block per idle interval so height-gated states (stake activation, confirmation depth) advance on their own. On by default at one block per 60s of empty mempool; set `IDLE_MINE_INTERVAL_MS=0` (or call `set_idle_mine_interval` with `0`) on a venue whose tests count blocks.
- **Deterministic reorg testing:** `invalidate_block`/`reconsider_block` roll a block back and re-evaluate chain selection without dropping to raw node RPC; auto-mining pauses automatically for the duration, and each re-reads the wallet balance so a reorg that strands the matured coinbase shows up as `wallet_funded: false`
- **Mock clock control:** `set_mock_time` pins the node clock via `setmocktime` so time-based expiries land on a deterministic block; refused on mainnet
- **Loop diagnostics:** `status` reports `wallet_ready`, `wallet_balance`, `wallet_funded`, `mempool_size`, `mempool_size_at`, `blocks_mined`, `last_mine_at`, `consecutive_errors`, `mine_failures`, `mining_paused`, `mining_started`, `fill_running`, and `fill_mempool` (the current or last fill run: phase, requested, sent, start and finish times; `null` before the first) for operators and CI. `mining_paused` is `true` whenever the loop cannot mine, including while a fill runs after `continue_mining`, and `health` answers reason `filling` then. `status` reads the node mempool on demand, including while mining is paused or a fill is running: concurrent requests share one read, and a read is reused for at most one second (`STATUS_MEMPOOL_FRESHNESS_MS`) so a flood of `status` calls cannot load the node, but never across a mine, send or reorg made through this miner. A failed read leaves the prior size and timestamp in place and increments `consecutive_errors`, so consumers must reject that stale value. `mine_failures` is the separate failed-block-generation streak. `wallet_ready` means startup finished and is never re-evaluated; a reorg drill asking whether the wallet can still fund a send reads `wallet_funded` (`wallet_balance` is `null` when the last read failed, which is not funded either)
- **Deployment-aware API key auth:** `MINER_API_KEY` is optional for local regtest and required on testnet; when set, mutating requests require a matching `X-API-Key` header while `ping`/`status`/`health` stay exempt
- **Mempool stress testing:** `fill_mempool` constructs and broadcasts thousands of raw Bitcoin transactions using BIP32/BIP39 key derivation and PSBT signing; `cancel_fill_mempool` stops a running fill after the node call in flight and leaves the miner paused until `continue_mining`
- **Exponential backoff:** automatic retry with capped exponential backoff (200 ms to 30s) on RPC connection failures
- **Pinned wallet fee rate:** a fixed funding fee ceiling keeps an inflated `estimatesmartfee` on a matured regtest chain from failing `send_funds`/`fill_mempool`; BTC passes 100 sat/vB as `sendtoaddress`'s per-call `fee_rate` and never calls `settxfee`, while LTC/DOGE pin 0.001 coins/kB wallet-wide through `settxfee`, applied again after a wallet reload (which daemon gets which mechanism, and when the estimate remains, is in the operations guide of the documentation repo)
- **Graceful shutdown:** SIGTERM handler allows the current mining loop iteration to complete before exiting
- **Input validation:** rejects invalid addresses, amounts, timer values, and transaction quantities before any RPC call
- **Error sanitization:** RPC credentials never exposed in error messages or console output
- **Concurrent call protection:** `fillMempool` mutex prevents overlapping stress test runs with automatic flag restoration
- **Stall-aware container health:** the Docker HEALTHCHECK probes `health`, not `ping`. `ping` always answers 200, so a miner wedged on wallet preparation or a run of failed mining cycles read healthy forever; `health` answers 503 once the cold-start grace (`MINER_WALLET_GRACE_MS`, default 60000) has passed with no wallet, or after `MINER_STALL_ERROR_THRESHOLD` (default 5) consecutive failures on either streak: RPC/mempool reads (`reason: consecutive_errors`) or block generations (`reason: mine_failures`). A deliberate `pause_mining` stays healthy.
- **Docker-ready:** Alpine Node 22, non-root user, JSON-RPC healthcheck, Helmet security headers
- **1003+ tests:** unit, integration, e2e, smoke, boundary, security, fuzz, chaos, performance, mutation, and regression testing

## Documentation

Full regtest miner documentation is available in the [xchain-documentation](https://github.com/XChain-Platform/xchain-documentation/tree/master/components/regtest-miner) repository:

| Document                                                                                                                       | Description                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| [README](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/regtest-miner/README.md)               | Overview, features, installation, quick start, scripts, dependencies        |
| [Architecture](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/regtest-miner/architecture.md)   | Component diagram, source files, mining loop, wallet lifecycle, fillMempool |
| [Configuration](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/regtest-miner/configuration.md) | Environment variables, internal constants, timer behavior, backoff          |
| [Operations](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/regtest-miner/operations.md)       | JSON-RPC API endpoints, startup sequence, Docker, troubleshooting           |

## Quick Start

```bash
git clone https://github.com/XChain-Platform/xchain-regtest-miner.git
cd xchain-regtest-miner
npm install
```

Create a `.env` file:

```env
NETWORK=regtest
NODE_URL=localhost
NODE_PORT=18443
NODE_USER=rpc
NODE_PASSWORD=rpc
REGTEST_MINER_API_PORT=3005
```

Start the miner:

```bash
npm run api
```

## Configuration

| Variable                      | Required   | Default          | Description                                                                                                                                                                                                                                                                     |
| ----------------------------- | ---------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NETWORK`                     | Yes        | (none)           | Must resolve to `regtest` or `testnet` (accepts the platform's `coin-network` form, e.g. `bitcoin-regtest`); `mainnet` is refused and testnet requires `MINER_API_KEY` at startup                                                                                               |
| `NODE_URL`                    | Yes        | (none)           | Coin node JSON-RPC host with optional `http://` or `https://`; a bare host uses HTTP and `NODE_PORT` always supplies the port; remote HTTP logs a plaintext warning; use `NODE_EXTRA_CA_CERTS` to trust a private proxy CA without disabling certificate validation             |
| `NODE_PORT`                   | Yes        | (none)           | Coin node JSON-RPC port (1-65535)                                                                                                                                                                                                                                               |
| `NODE_USER`                   | Yes        | (none)           | RPC username                                                                                                                                                                                                                                                                    |
| `NODE_PASSWORD`               | Yes        | (none)           | RPC password                                                                                                                                                                                                                                                                    |
| `REGTEST_MINER_API_PORT`      | Yes        | (none)           | Miner JSON-RPC API listening port (1-65535)                                                                                                                                                                                                                                     |
| `MINER_CORS_ORIGIN`           | No         | Disabled         | Browser origin allowlist, as one origin or a comma-separated list; unset or empty disables CORS; any `*` entry disables CORS unless `MINER_API_KEY` is set; the shared `CORS_ORIGIN` is never read; browser-based developer faucets must list their origin                      |
| `MINER_API_KEY`               | On testnet | Disabled         | Required on testnet and optional on regtest; when set, requires a matching `X-API-Key` header on mutating requests (401 otherwise); `ping`/`status`/`health` are always exempt                                                                                                  |
| `NODE_RPC_TIMEOUT`            | No         | `60000`          | HTTP timeout in milliseconds for coin node JSON-RPC calls; a value that is not a plain non-negative integer falls back to `60000`, and `0` disables the timeout                                                                                                                 |
| `MINER_WALLET_GRACE_MS`       | No         | `60000`          | Cold-start grace before `health` calls a not-yet-ready wallet a stall; keep the Docker `--start-period` at least this long                                                                                                                                                      |
| `MINER_STALL_ERROR_THRESHOLD` | No         | `5`              | Consecutive failures, on either streak (`consecutive_errors` RPC/mempool reads, `mine_failures` block generations), before `health` answers 503                                                                                                                                 |
| `NODE_FLUSH_INTERVAL_MS`      | No         | `300000` (5 min) | After an idle block, force the node to write its block index to disk (a `gettxoutsetinfo` call) at most this often, so a hard power-off loses minutes of blocks instead of up to an hour (dogecoind writes its index hourly); best-effort, never delays mining; `0` disables it |
| `IDLE_MINE_INTERVAL_MS`       | No         | `60000` (on)     | Mine one empty block after the mempool has been idle this long, so height-gated states can advance with no transactions in flight; `0` disables it (set that on a venue whose tests count blocks); also settable at runtime via `set_idle_mine_interval`                        |

## Scripts

| Command                      | Description                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| `npm run api`                | Start the miner and JSON-RPC API server                                                         |
| `npm test`                   | All tests (~1,562 tests)                                                                        |
| `npm run test:smoke`         | Smoke tests (12 tests)                                                                          |
| `npm run test:e2e`           | End-to-end tests (77 tests)                                                                     |
| `npm run test:security`      | Security tests (input validation, error sanitization, env validation, API hardening, 161 tests) |
| `npm run test:fuzz`          | Fuzz tests (property-based via fast-check, 124 tests)                                           |
| `npm run test:fuzz:quick`    | Quick fuzz (60s timeout, 124 tests)                                                             |
| `npm run test:chaos`         | Chaos engineering tests (25 tests)                                                              |
| `npm run test:performance`   | Performance tests (28 tests)                                                                    |
| `npm run test:mutation`      | Mutation testing (Stryker Mutator)                                                              |
| `npm run test:mutation:unit` | Unit-only mutation testing                                                                      |
| `npm run test:regression`    | Regression tests: T1 standard gate (83 tests)                                                   |
| `npm run test:regression:t0` | Regression T0: critical gate (45 tests, < 15s)                                                  |
| `npm run test:regression:t1` | Regression T1: standard (83 tests, < 2 min)                                                     |
| `npm run test:regression:t2` | Regression T2: full E2E (147 tests, < 10 min)                                                   |

## Test Suite

| Type        | Tests    | Description                                                                                                                                                                                  |
| ----------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | 216      | `xchain_regtest_miner.test.js`, `blockchain_connector.test.js`, `api.test.js`, and 7 more: constructor, timers, wallet prep, mining loop, fillMempool chunking, RPC formatting, API dispatch |
| Integration | 80       | 4 seam files: HTTP/JSON-RPC, Miner/Connector sequences, fillMempool/bitcoinjs-lib crypto, Connector/MockRpcServer                                                                            |
| E2E         | 26       | StatefulMockNode: startup lifecycle, mempool detection, block generation, fill-mempool, API, chain state, resilience                                                                         |
| Smoke       | 12       | Instantiation, wallet prep paths, mempool detection, timer expiry, pause/resume, API health                                                                                                  |
| Boundary    | 189      | Timer edges, mempool state machine, fillMempool quantities, wallet state transitions, RPC edge cases, combined scenarios                                                                     |
| Security    | 159      | Input validation, env validation, connector error sanitization, error disclosure, API hardening, resource exhaustion                                                                         |
| Fuzz        | 124      | Property-based via fast-check: RPC parameters, RPC responses, fillMempool stress, mining loop edge cases, timer behavior                                                                     |
| Chaos       | 22       | RPC disruption, timeout, flapping, response corruption, auth failures, fillMempool interruption, SIGTERM                                                                                     |
| Performance | 28       | Block generation latency, mempool polling, fillMempool scaling, RPC latency, sustained load, API throughput                                                                                  |
| Mutation    | -        | Stryker Mutator: full service and unit-only configs, 90% high / 75% low / 60% break thresholds                                                                                               |
| Regression  | 147      | Three-tier suite: T0 critical gate (45), T1 standard (89), T2 full E2E (13)                                                                                                                  |
| **Total**   | **1003** |                                                                                                                                                                                              |

---

**Copyright &copy; 2025-2026 Dankest, LLC**

**Based on XChain Platform by Dankest, LLC &ndash; https://dankest.llc**

Licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0-or-later)
with a commercial license available for proprietary use.

You may use, modify, and distribute this material under the terms of the License.
See [LICENSE](./LICENSE.md) and [NOTICE](./NOTICE.md) for full terms.
See the [licensing overview](https://docs.xchain.io/legal/LICENSING.html).
