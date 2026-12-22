'use strict';

const assert = require('assert');
const { createRpcMethods } = require('../../../src/api/rpc_methods.js');
const blockGeneration = require('../../../src/XChainRegtestMiner/block_generation.js');

function recoveryHarness({ endHeight = 104, flag = 'timedOut', blockHash = 'ok' } = {}) {
    let heightReads = 0;
    let blockHashCalls = 0;
    const connector = {
        async generateToAddress() {
            const err = new Error('Error generating to address');
            if (flag) err[flag] = true;
            throw err;
        },
        async getBlockchainInfo() {
            return { blocks: heightReads++ === 0 ? 100 : endHeight };
        },
        async getRpcInfo() {
            return { active_commands: [] };
        },
    };
    if (blockHash !== 'missing') {
        connector.getBlockHash = async (height) => {
            blockHashCalls++;
            if (blockHash === 'throws') throw new Error('hash read failed');
            return 'hash-' + height;
        };
    }
    const miner = {
        _blocksMined: 0,
        _mineUnsettled: null,
        _statusMempoolEpoch: 0,
        walletAddress: 'bcrt1qtest',
        connector,
        async generateBlocks(count) {
            return blockGeneration.generateBlocksRaw.call(this, count);
        },
        async sleep() {},
    };
    return { miner, methods: createRpcMethods(miner, {}), blockHashCalls: () => blockHashCalls };
}

describe('completed mine timeout recovery', function () {
    it('keeps the error shape when the connector cannot read block hashes', async function () {
        const { methods } = recoveryHarness({ blockHash: 'missing' });
        const result = await methods.generate_blocks({ count: 4 });
        assert.strictEqual(result.mined, 4);
        assert.strictEqual(result.requested, 4);
        assert.match(result.error, /mined 4 of 4 requested blocks/);
    });

    it('keeps the error shape when a recovered hash read fails', async function () {
        const { methods } = recoveryHarness({ blockHash: 'throws' });
        const result = await methods.generate_blocks({ count: 4 });
        assert.strictEqual(result.mined, 4);
        assert.strictEqual(result.requested, 4);
        assert.match(result.error, /mined 4 of 4 requested blocks/);
    });

    it('recovers an execution-uncertain mine at exact post-tip heights', async function () {
        const { methods } = recoveryHarness({ flag: 'executionUncertain' });
        assert.deepStrictEqual(await methods.generate_blocks({ count: 4 }), {
            count: 4,
            hashes: ['hash-101', 'hash-102', 'hash-103', 'hash-104'],
        });
    });

    it('does not read hashes for a partial timed-out mine', async function () {
        const { methods, blockHashCalls } = recoveryHarness({ endHeight: 103 });
        const result = await methods.generate_blocks({ count: 4 });
        assert.strictEqual(result.mined, 3);
        assert.strictEqual(blockHashCalls(), 0);
    });

    it('does not recover an unflagged complete failure', async function () {
        const { methods, blockHashCalls } = recoveryHarness({ flag: null });
        const result = await methods.generate_blocks({ count: 4 });
        assert.strictEqual(result.mined, 4);
        assert.ok(result.error);
        assert.strictEqual(blockHashCalls(), 0);
    });
});
