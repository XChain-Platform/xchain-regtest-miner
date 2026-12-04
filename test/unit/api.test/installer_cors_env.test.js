// Copyright (c) 2025-2026 Dankest, LLC
// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Regtest installers hand every service CORS_ORIGIN='*' and give the miner no
// API key. These boot the real entry point under that environment and pin that
// a hostile browser preflight still gets no allow-origin header, so no web page
// can reach send_funds or invalidate_block on a keyless miner.

const assert = require('assert');
const http = require('http');
const axios = require('axios');
const express = require('express');
const sinon = require('sinon');
const XChainRegtestMiner = require('../../../src/XChainRegtestMiner');
const { createJsonRpcDispatcher } = require('../../../src/api/jsonrpc_dispatch');
const { createApiApp, resolveCorsOrigin } = require('../../../src/api/startup');

const API_PATH = require.resolve('../../../src/api');
const CONFIG_PATH = require.resolve('../../../src/config');

// The environment a regtest install gives the miner container: the shared
// wildcard, no miner key and no miner-specific origin list.
const INSTALLER_REGTEST_ENV = {
    NETWORK: 'bitcoin-regtest',
    NODE_URL: 'localhost',
    NODE_PORT: '18443',
    NODE_USER: 'user',
    NODE_PASSWORD: 'password',
    REGTEST_MINER_API_PORT: '3005',
    IDLE_MINE_INTERVAL_MS: '0',
    CORS_ORIGIN: '*',
    MINER_API_KEY: '',
    MINER_CORS_ORIGIN: '',
};

function withEnvironment(values, run) {
    const saved = {};
    for (const key of Object.keys(values)) {
        saved[key] = process.env[key];
        process.env[key] = values[key];
    }
    const restore = () => {
        for (const key of Object.keys(saved)) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    };
    return run().finally(restore);
}

// Boots src/api.js the way the container does and returns the Express app it
// would have listened with.
async function bootEntryPoint(overrides = {}) {
    sinon.stub(axios, 'post').callsFake(async (url, body) => {
        if (body.method === 'getblockchaininfo') return { data: { result: { chain: 'regtest' }, error: null, id: 1 } };
        throw new Error('unexpected RPC ' + body.method);
    });
    sinon.stub(XChainRegtestMiner.prototype, 'start').resolves();
    let bootedApp = null;
    sinon.stub(express.application, 'listen').callsFake(function () {
        bootedApp = this;
        return { close: sinon.stub() };
    });
    await withEnvironment({ ...INSTALLER_REGTEST_ENV, ...overrides }, async () => {
        delete require.cache[API_PATH];
        delete require.cache[CONFIG_PATH];
        try {
            await require(API_PATH).startApi();
        } finally {
            delete require.cache[API_PATH];
            delete require.cache[CONFIG_PATH];
        }
    });
    assert.ok(bootedApp, 'the entry point must reach listen');
    return bootedApp;
}

async function preflightAllowOrigin(app, origin) {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/', {
            method: 'OPTIONS',
            headers: {
                Origin: origin,
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'content-type',
            },
        });
        return response.headers.get('access-control-allow-origin');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

describe('miner CORS under the regtest installer environment', function () {
    beforeEach(function () {
        this.warn = sinon.stub(console, 'warn');
    });

    afterEach(function () {
        sinon.restore();
    });

    it('keeps CORS closed when the shared CORS_ORIGIN wildcard reaches a keyless miner', async function () {
        const app = await bootEntryPoint();
        assert.strictEqual(await preflightAllowOrigin(app, 'https://hostile.example'), null);
    });

    it('echoes an origin listed in MINER_CORS_ORIGIN', async function () {
        const app = await bootEntryPoint({ MINER_CORS_ORIGIN: 'http://localhost:5173' });
        assert.strictEqual(await preflightAllowOrigin(app, 'http://localhost:5173'), 'http://localhost:5173');
        assert.strictEqual(await preflightAllowOrigin(app, 'https://hostile.example'), null);
    });

    it('ignores a MINER_CORS_ORIGIN wildcard on a keyless miner and says so', async function () {
        const app = await bootEntryPoint({ MINER_CORS_ORIGIN: '*' });
        assert.strictEqual(await preflightAllowOrigin(app, 'https://hostile.example'), null);
        assert.ok(this.warn.calledWithMatch(/MINER_CORS_ORIGIN wildcard ignored/));
    });

    it('honours a MINER_CORS_ORIGIN wildcard once MINER_API_KEY is set', async function () {
        const app = await bootEntryPoint({ MINER_CORS_ORIGIN: '*', MINER_API_KEY: 'test-key' });
        assert.strictEqual(await preflightAllowOrigin(app, 'https://hostile.example'), '*');
    });
});

describe('API app CORS seams', function () {
    afterEach(function () {
        sinon.restore();
    });

    it('allows only configured browser origins', async function () {
        const app = createApiApp(undefined, { corsOrigin: 'app://wallet, app://desktop' });
        app.get('/probe', (req, res) => res.json({ ready: true }));
        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const url = 'http://127.0.0.1:' + server.address().port + '/probe';

        try {
            const allowed = await fetch(url, { headers: { Origin: 'app://wallet' } });
            const denied = await fetch(url, { headers: { Origin: 'app://hostile' } });
            assert.strictEqual(allowed.headers.get('access-control-allow-origin'), 'app://wallet');
            assert.strictEqual(denied.headers.get('access-control-allow-origin'), null);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it('does not dispatch a text/plain JSON-RPC body', async function () {
        const sendFunds = sinon.stub().resolves('txid');
        const app = createApiApp();
        app.use(createJsonRpcDispatcher({ send_funds: sendFunds }));
        const server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        try {
            await fetch('http://127.0.0.1:' + server.address().port + '/', {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain', Origin: 'app://hostile' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'send_funds', params: {} }),
            });
            assert.strictEqual(sendFunds.called, false);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});

describe('resolveCorsOrigin', function () {
    for (const [label, raw, apiKey, expected] of [
        ['unset', undefined, null, false],
        ['empty', ' , ', null, false],
        ['one origin', 'app://wallet', null, ['app://wallet']],
        ['an origin list', 'app://wallet, app://desktop', null, ['app://wallet', 'app://desktop']],
        ['a keyless wildcard', '*', null, false],
        ['a keyless list holding a wildcard', 'app://wallet, *', null, false],
        ['a keyed wildcard', '*', 'test-key', '*'],
        ['a keyed list holding a wildcard', 'app://wallet, *', 'test-key', '*'],
    ]) {
        it('resolves ' + label, function () {
            assert.deepStrictEqual(resolveCorsOrigin(raw, apiKey, { warn: sinon.stub() }), expected);
        });
    }
});
