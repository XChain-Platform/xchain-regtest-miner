/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Regtest Miner - Block Generation
 *
 * Queued and raw block generation, the auto-mine start loop and the
 * status snapshot, installed onto the XChainRegtestMiner prototype.
 *
 ********************************************************************/

'use strict';

const assert = require('assert');
const { test } = require('node:test');
const { MAX_GENERATE_BLOCKS, logger } = require('./constants.js');
const { sendFundsToAddress: sendFundsWithoutAmountCap } = require('./wallet_setup.js');
const { assertMineSettled, readNodeHeight, settleAfterMineTimeout } = require('./mine_settle.js');
const { runMineLoop } = require('./mine_loop.js');
const { noteMempoolChanged, refreshStatusMempool } = require('./status_mempool_read.js');
const { fillProgressSnapshot } = require('./fill_progress.js');
const { PROCESS_ENV } = require('../config.js');
const { createRpcMethods } = require('../api/rpc_methods.js');

const DEFAULT_WALLET_FUNDED_FLOOR = 1;
const DEFAULT_SEND_FUNDS_MAX_AMOUNT = 100;

function configuredAmount(value, fallback) {
    if (value == null || String(value).trim() === '') return fallback;
    const amount = Number(value);
    return Number.isFinite(amount) && amount > 0 ? amount : fallback;
}

function walletFundedFloor() {
    return configuredAmount(PROCESS_ENV.MINER_WALLET_FUNDED_FLOOR, DEFAULT_WALLET_FUNDED_FLOOR);
}

function sendFundsMaxAmount() {
    return configuredAmount(PROCESS_ENV.MINER_SEND_FUNDS_MAX_AMOUNT, DEFAULT_SEND_FUNDS_MAX_AMOUNT);
}

// Attach what a failed mine actually landed, so generate_blocks can report it
// instead of a bare error. minedBlocks is the height delta (null when either read
// failed or the node never settled); the blocks are credited to blocks_mined
// because the node did generate them. A delta past the request means something
// else mined meanwhile, so it is capped rather than claimed.
function reportPartialMine(err, requested, startHeight, endHeight) {
    if (!err || typeof err !== 'object') return null;
    const mined =
        startHeight !== null && endHeight !== null ? Math.min(Math.max(0, endHeight - startHeight), requested) : null;
    err.requestedBlocks = requested;
    err.minedBlocks = mined;
    if (mined > 0) {
        this._blocksMined += mined;
        this._lastMineAt = Date.now();
        logger.warn('generatetoaddress failed after the node mined ' + mined + ' of ' + requested + ' blocks');
    }
    return mined;
}

async function readCompletedMineHashes(startHeight, count) {
    if (typeof this.connector.getBlockHash !== 'function') return null;
    const hashes = [];
    try {
        for (let offset = 1; offset <= count; offset++) {
            hashes.push(await this.connector.getBlockHash(startHeight + offset));
        }
    } catch (err) {
        return null;
    }
    return hashes;
}

// Graceful shutdown on SIGTERM/SIGINT: stop the mining loop, close the API
// server, then exit. Merely flipping this._shutdown is not enough: registering
// a signal listener suppresses Node's default terminate, and the listening
// Express server keeps the event loop alive, so the process would hang until
// docker's stop-grace SIGKILL. Close the server (thread in via api.js) and exit.
function installShutdownHandlers() {
    this._sigTermHandler = (signal) => {
        logger.info('Received ' + (signal || 'SIGTERM') + ', shutting down gracefully...');
        this._shutdown = true;
        const done = () => process.exit(0);
        if (this.apiServer && typeof this.apiServer.close === 'function') {
            this.apiServer.close(done);
            // Failsafe: force exit if lingering keep-alive sockets stall close().
            setTimeout(done, 2000).unref();
        } else {
            done();
        }
    };
    process.on('SIGTERM', () => this._sigTermHandler('SIGTERM'));
    process.on('SIGINT', () => this._sigTermHandler('SIGINT'));
}

module.exports = {
    async sendFundsToAddress(address, amount) {
        const maxAmount = sendFundsMaxAmount();
        if (typeof amount === 'number' && Number.isFinite(amount) && amount > maxAmount) {
            const error = new Error(
                'send_funds amount ' +
                    amount +
                    ' exceeds the configured per-call maximum of ' +
                    maxAmount +
                    ' coins (MINER_SEND_FUNDS_MAX_AMOUNT)',
            );
            error.callerSafe = true;
            throw error;
        }
        return this.sendFundsUncapped(address, amount);
    },

    // The send itself, without the per-call cap. The cap bounds the external
    // send_funds RPC; fillMempool's own funding sends are the fill's work, bounded
    // by MAX_FILL_MEMPOOL_QUANTITY, and a lowered cap would otherwise refuse them
    // on every attempt.
    async sendFundsUncapped(address, amount) {
        try {
            return await sendFundsWithoutAmountCap.call(this, address, amount);
        } finally {
            noteMempoolChanged.call(this);
        }
    },

    // Throws on invalid count, like setMiningTime: a sentinel
    // return of `[]` would let generate_blocks({count:0|-1|'abc'}) silently
    // answer {count: 0, hashes: []} through the controller with no error.
    async generateBlocks(count) {
        // Refuse an EXTERNAL mine while a fill is building the mempool. fillMempool
        // flips keepMining false and drains _generateQueue once (the bare
        // "await this._generateQueue" at the top of its body), which stops the
        // auto-mine loop and any mine already queued, and stops nothing after that:
        // api.js exposes generate_blocks with no mining gate, so a mine arriving
        // during the several-minute broadcast loop mined the stress transactions
        // straight back out and fill_mempool still answered "ok". Checked
        // SYNCHRONOUSLY, before any await and before the queue append, for the same
        // reason fillMempool claims its own mutex before its first await: a guard
        // that straddles an await is not a guard. fillMempool's own funding mines
        // and prepareWallet's warmup take _generateBlocksQueued below and are
        // unaffected. This cannot fire from the auto-mine loop: both of its mine
        // sites re-read fillMempoolRunning (loopMayMine) with no await before the
        // call, and fillMempool sets that flag before its first await. Re-reading
        // keepMining alone would not do, since continue_mining can set it mid-fill.
        if (this.fillMempoolRunning) {
            throw new Error('mining is disabled while fill_mempool is running');
        }
        return this.generateBlocksQueued(count);
    },

    // The mine itself, reachable while a fill holds the public entry point shut.
    // fillMempool's funding mines and prepareWallet's warmup are the only callers
    // that may bypass that guard: they are the fill's own work, not a competing
    // block, and routing them through the public method would make fillMempool
    // throw on itself.
    async generateBlocksQueued(count) {
        if (!Number.isInteger(count) || count <= 0) {
            throw new Error('count must be a positive integer');
        }
        // Cap the per-call block count. generatetoaddress mines synchronously on the
        // node, so an unbounded count (e.g. from the unauthenticated-by-default
        // generate_blocks RPC) blocks the node for minutes-to-forever; and because
        // every mining caller serializes behind _generateQueue, that one call also
        // wedges the auto-mine loop and every pause/fillMempool barrier queued behind
        // it. fillMempool is already capped the same way (MAX_FILL_MEMPOOL_QUANTITY);
        // this closes the sibling gap on the block-generation path.
        if (count > MAX_GENERATE_BLOCKS) {
            throw new Error('count exceeds maximum of ' + MAX_GENERATE_BLOCKS);
        }
        // Serialize all callers (auto-mine loop + generate_blocks RPC) behind a
        // single promise chain so concurrent calls never issue overlapping
        // generateToAddress requests against the node. The chain itself is kept
        // on a rejection-swallowing tail (`.catch`) so that one failed mining
        // attempt does not poison the queue: the next caller still runs, while
        // this caller still receives its own success/failure via `run`.
        // Snapshot the reorgs in flight at APPEND time. A reorg raised later
        // captured the queue tail this append is joining, so it already waits for
        // this mine; making this mine wait for it too is the deadlock.
        const heldBy = [...this._reorgMineHolds.values()].map((hold) => hold.held);
        const run = this._generateQueue.then(() => this.mineWhenReorgIdle(count, heldBy));
        this._generateQueue = run.catch(() => {});
        return run;
    },

    async generateBlocksRaw(numberOfBlocks) {
        assertMineSettled.call(this);
        // Baseline height, read inside this serialized slot so no queued mine can
        // move it. A failed generatetoaddress (a client timeout above all) may still
        // have landed some or all of the blocks: without this read the caller got a
        // bare error for a branch that was in fact mined. null (unreadable) leaves
        // the count unknown and never blocks the mine.
        const startHeight = await readNodeHeight.call(this);
        let hashes;
        try {
            hashes = await this.connector.generateToAddress(numberOfBlocks, this.walletAddress);
        } catch (err) {
            // Hold the queue for failures where the node may have accepted the
            // request. Confirmed refusals only need the final height read.
            const endHeight =
                err && (err.timedOut || err.executionUncertain)
                    ? await settleAfterMineTimeout.call(this)
                    : await readNodeHeight.call(this);
            const mined = reportPartialMine.call(this, err, numberOfBlocks, startHeight, endHeight);
            const timedOut = err && (err.timedOut || err.executionUncertain);
            const complete =
                mined === numberOfBlocks &&
                startHeight !== null &&
                endHeight !== null &&
                endHeight - startHeight === numberOfBlocks;
            if (timedOut && complete) {
                const recoveredHashes = await readCompletedMineHashes.call(this, startHeight, numberOfBlocks);
                if (recoveredHashes !== null) return recoveredHashes;
            }
            throw err;
        } finally {
            // Even a failed mine may have landed blocks and emptied the mempool.
            noteMempoolChanged.call(this);
        }

        // Count every mine that flows through this serialized chokepoint (auto-mine
        // loop, generate_blocks RPC, fillMempool, prepareWallet warmup). blocks_mined
        // is a monotonic count of blocks this service generated (mining work
        // performed), not chain height: it intentionally does NOT decrement after an
        // invalidate_block rollback. Credit the hashes the node returned, not the
        // count requested, so the counter never reports a block that was not mined.
        this._blocksMined += hashes.length;
        this._lastMineAt = Date.now();

        if (numberOfBlocks > 1) {
            logger.info(numberOfBlocks + ' new blocks have been generated');
        } else if (numberOfBlocks > 0) {
            logger.info('A new block has been generated');
        }
        return hashes;
    },

    async start() {
        // Snapshot operator intent first: the API listens during preparation, so a
        // pause, fill or continue can land before the loop exists.
        const operatorGeneration = this._operatorMiningGeneration;
        this._startupOperatorGeneration = operatorGeneration;
        //Prepare the wallet
        await this.prepareWallet();

        //Loop to check if there are transactions in the mempool, if there are, then
        //Wait some time for new txs, if there is a new tx in that time, then extended the waiting time again
        //If there are no new tx in that time, then mine a block
        logger.info('Ready. Checking for new txs');

        installShutdownHandlers.call(this);

        const loop = {
            lastRawMempoolLength: 0,
            initialStartToMine: 0,
            extendedStartToMine: 0,
            consecutiveErrors: 0,
            // Baseline for the mine-empty heartbeat on a miner that has not mined yet,
            // so enabling it never fires a block the instant the loop starts.
            watchingSince: Date.now(),
        };
        // Switch mining on only if no operator control landed during preparation;
        // otherwise its "ok" stands, as it would after ready.
        if (this._operatorMiningGeneration === operatorGeneration) {
            if (this._reorgPauseDepth > 0) {
                // A reorg primitive is mid-call: hand the resume to its last exit,
                // and leave the generation alone so that exit still owns the restore.
                this._reorgPauseWasMining = true;
            } else {
                this.setKeepMining(true);
            }
        }
        // Reached only after prepareWallet() resolved, so from here a keepMining=false
        // is an operator pause rather than startup. Never reset: pauseMining() only
        // clears keepMining, and a paused loop has still started.
        this.miningStarted = true;

        await runMineLoop.call(this, loop);
    },

    // The mempool size is at most STATUS_MEMPOOL_FRESHNESS_MS old and never predates
    // a mine, send or reorg this miner finished (see status_mempool_read.js).
    async getFreshStatus() {
        await refreshStatusMempool.call(this);
        return this.getStatus();
    },

    getStatus() {
        return {
            wallet_ready: this.walletReady,
            // A missing or failed balance read is not funded. wallet_balance_at records
            // the last read attempt so consumers can distinguish stale status.
            wallet_balance: this.balance,
            wallet_funded: typeof this.balance === 'number' && this.balance >= walletFundedFloor(),
            wallet_balance_at: this._balanceReadAt,
            mempool_size: this._mempoolSize,
            mempool_size_at: this._mempoolReadAt,
            // 0 = mempool-driven mining only (the default). Non-zero = the loop
            // also mines one empty block per interval while the mempool is empty,
            // so height-gated states (stake activation, confirmation depth) advance
            // on an idle chain without dropping to raw node RPC.
            idle_mine_interval_ms: this.idleMineIntervalMs,
            // The interval resolved when this service booted. Runtime controls
            // change the live interval above but leave this restore target fixed.
            idle_mine_interval_boot_ms: this.idleMineIntervalBootMs,
            blocks_mined: this._blocksMined,
            last_mine_at: this._lastMineAt,
            consecutive_errors: this._consecutiveErrors,
            // Consecutive FAILED MINES, on its own streak: consecutive_errors is
            // zeroed by a successful mempool read, so it cannot report a miner that
            // is answering RPC but unable to generate a block.
            mine_failures: this._mineFailures,
            mine_unsettled: this._mineUnsettled
                ? { since: this._mineUnsettled.since, last_height: this._mineUnsettled.lastHeight }
                : null,
            // Surface the paused state so a fill_mempool / invalidate_block that was never
            // paired with continue_mining is observable as a deliberate pause rather than
            // reading as a node hang (the loop holds keepMining=false until resumed).
            // A running fill counts as paused whatever keepMining says: continue_mining
            // can set it mid-fill, and the loop still cannot mine until the fill ends.
            mining_paused: !this.keepMining || this.fillMempoolRunning === true,
            fill_running: this.fillMempoolRunning === true,
            // The current or last fill_mempool run (phase, requested, sent, times),
            // null when none has run since boot.
            fill_mempool: fillProgressSnapshot.call(this),
            // Distinguishes the identical keepMining=false of a miner still preparing
            // its wallet from that of a paused one, so a probe can call the first a
            // stall and the second healthy.
            mining_started: this.miningStarted,
        };
    },
};

if (require.main === module) {
    test('a timed-out but complete mine returns a success shape', async function () {
        let heightReads = 0;
        const miner = {
            _blocksMined: 0,
            _mineUnsettled: null,
            _statusMempoolEpoch: 0,
            walletAddress: 'bcrt1qtest',
            connector: {
                async generateToAddress() {
                    const err = new Error('Error generating to address');
                    err.timedOut = true;
                    throw err;
                },
                async getBlockchainInfo() {
                    return { blocks: heightReads++ === 0 ? 100 : 102 };
                },
                async getRpcInfo() {
                    return { active_commands: [] };
                },
                async getBlockHash(height) {
                    return 'hash-' + height;
                },
            },
            async generateBlocks(count) {
                return module.exports.generateBlocksRaw.call(this, count);
            },
            async sleep() {},
        };
        const methods = createRpcMethods(miner, {});

        assert.deepStrictEqual(await methods.generate_blocks({ count: 2 }), {
            count: 2,
            hashes: ['hash-101', 'hash-102'],
        });
    });
}
