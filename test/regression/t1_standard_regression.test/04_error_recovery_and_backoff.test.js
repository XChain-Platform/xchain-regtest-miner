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
 * T1 Regression Tests: Standard Regression
 *
 * Comprehensive regression suite covering BlockchainConnector RPC methods,
 * integration seams (Miner↔Connector sequences), boundary conditions,
 * security validation, and fillMempool chunking logic.
 *
 * Target runtime: < 2 minutes
 * Trigger: every PR and merge to main
 */
const assert = require('assert');
const sinon = require('sinon');
const BlockchainConnector = require('../../../src/rpc/blockchain_connector');
const { CHECK_BLOCK_DELAY_MS } = require('../../../src/XChainRegtestMiner/constants');

// ═══════════════════════════════════════════════════════════════════════
// Section E: Exponential Backoff Regression
// ═══════════════════════════════════════════════════════════════════════

let XChainRegtestMiner, miner, connectorStub, clock;

function registerBackoffHooks() {
    beforeEach(function () {
        connectorStub = {
            getWalletInfo: sinon.stub().resolves({ walletname: 'w' }),
            loadWallet: sinon.stub(),
            createWallet: sinon.stub(),
            getNewAddress: sinon.stub().resolves('bcrt1qtest'),
            getBalance: sinon.stub().resolves(50.0),
            getBlockchainInfo: sinon.stub().resolves({ blocks: 200 }),
            generateToAddress: sinon.stub().resolves(['blockhash1']),
            getRawMempool: sinon.stub().resolves([]),
            sendToAddress: sinon.stub().resolves('txid_abc'),
            setTxFee: sinon.stub().resolves(true),
            setWalletName: sinon.stub(),
        };

        sinon.stub(BlockchainConnector.prototype, 'constructor');
        XChainRegtestMiner = require('../../../src/XChainRegtestMiner');
        miner = new XChainRegtestMiner('regtest', 'localhost', '18332', 'user', 'pass');
        miner.connector = connectorStub;

        sinon.stub(miner, 'prepareWallet').resolves();
        miner.walletAddress = 'bcrt1qtest';

        sinon.stub(console, 'log');
        sinon.stub(console, 'error');

        clock = sinon.useFakeTimers({ now: 1000000, shouldAdvanceTime: false });
    });

    afterEach(function () {
        clock.restore();
        sinon.restore();
        delete require.cache[require.resolve('../../../src/XChainRegtestMiner')];
    });
}

describe('T1 Regression: Error Recovery & Backoff', function () {
    registerBackoffHooks();

    describe('REG-T1-E01: Backoff on consecutive mempool errors', function () {
        it('logs backoff messages with increasing delays', async function () {
            let errorCount = 0;
            connectorStub.getRawMempool.callsFake(async () => {
                errorCount++;
                if (errorCount <= 3) throw new Error('connection lost');
                return [];
            });

            // Track sleep calls to verify backoff
            const sleepCalls = [];
            miner.sleep = sinon.stub().callsFake(async (ms) => {
                sleepCalls.push(ms);
                if (sleepCalls.length >= 6) throw new Error('__LOOP_BREAK__');
            });

            try {
                await miner.start();
            } catch (e) {
                if (e.message !== '__LOOP_BREAK__') throw e;
            }

            assert.ok(errorCount >= 3, 'Should have encountered errors');
            assert.deepStrictEqual(
                sleepCalls.slice(0, 3),
                [CHECK_BLOCK_DELAY_MS * 2, CHECK_BLOCK_DELAY_MS * 4, CHECK_BLOCK_DELAY_MS * 8],
                'backoff must double per consecutive error',
            );
            assert.strictEqual(sleepCalls[3], CHECK_BLOCK_DELAY_MS, 'a successful poll must restore the normal delay');
        });
    });
});

describe('T1 Regression: Error Recovery & Backoff', function () {
    registerBackoffHooks();
    describe('REG-T1-E02: Backoff resets after success', function () {
        it('consecutive error counter resets on successful operation', async function () {
            miner.maxTimeToMineTxs = 50;
            miner.addedTimeToMineTxs = 50;

            let callNum = 0;
            connectorStub.getRawMempool.callsFake(async () => {
                callNum++;
                if (callNum <= 2 || callNum === 4) throw new Error('fail');
                return [];
            });

            const sleepArgs = [];
            miner.sleep = sinon.stub().callsFake(async (ms) => {
                sleepArgs.push(ms);
                clock.tick(60);
                if (sleepArgs.length >= 8) throw new Error('__LOOP_BREAK__');
            });

            try {
                await miner.start();
            } catch (e) {
                if (e.message !== '__LOOP_BREAK__') throw e;
            }

            assert.deepStrictEqual(
                sleepArgs.slice(0, 4),
                [CHECK_BLOCK_DELAY_MS * 2, CHECK_BLOCK_DELAY_MS * 4, CHECK_BLOCK_DELAY_MS, CHECK_BLOCK_DELAY_MS * 2],
                'the first error after success must restart backoff at twice the poll delay',
            );
        });
    });
});
