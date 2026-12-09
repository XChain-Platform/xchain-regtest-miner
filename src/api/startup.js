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
 *********************************************************************/

const express = require('express');
const bodyParser = require('body-parser');
const helmet = require('helmet');
const cors = require('cors');
const XChainRegtestMiner = require('../XChainRegtestMiner');
const { installAuthentication } = require('./auth');
const { createRpcMethods } = require('./rpc_methods');
const { DEFAULT_NODE_FLUSH_INTERVAL_MS } = require('../XChainRegtestMiner/constants.js');
const { parseNodeEndpoint } = require('../rpc/node_endpoint');

const REQUIRED_ENV_VARS = ['NETWORK', 'NODE_URL', 'NODE_PORT', 'NODE_USER', 'NODE_PASSWORD', 'REGTEST_MINER_API_PORT'];

// Idle mine-empty heartbeat default when IDLE_MINE_INTERVAL_MS is unset. The
// auto-mine loop is otherwise mempool-driven only, so a rail restart that
// leaves the wallet already funded (prepareWallet mines nothing) and the
// mempool empty never advances height again until an unrelated transaction
// happens to land; a downstream tracker/encoder watching for a new block then
// reads stalled indefinitely with no operator lever to unstick it beyond a
// manual generate_blocks call. One minute keeps a rebooted rail self-healing
// well inside a 5-minute sync budget. An operator who sets IDLE_MINE_INTERVAL_MS
// explicitly, including "0", still gets exactly that value.
const DEFAULT_STARTUP_IDLE_MINE_INTERVAL_MS = 60000;

// Parses NODE_FLUSH_INTERVAL_MS: unset or blank gives the default, a plain
// non-negative integer is honored (0 disables), anything else warns and keeps the
// default, because the flush is best-effort and must not stop the miner booting.
function parseNodeFlushInterval(value, logger) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return DEFAULT_NODE_FLUSH_INTERVAL_MS;
    }
    const text = String(value).trim();
    if (!/^\d+$/.test(text)) {
        logger.warn(
            'Invalid NODE_FLUSH_INTERVAL_MS, using ' + DEFAULT_NODE_FLUSH_INTERVAL_MS + ': ' + text.slice(0, 40),
        );
        return DEFAULT_NODE_FLUSH_INTERVAL_MS;
    }
    return parseInt(text, 10);
}

function validateEnvVars(environment, network, logger) {
    const missing = REQUIRED_ENV_VARS.filter((name) => !environment[name] || environment[name].trim() === '');
    if (missing.length > 0) {
        logger.error('Missing required environment variables: ' + missing.join(', '));
        process.exit(1);
        return;
    }
    const portVars = ['NODE_PORT', 'REGTEST_MINER_API_PORT'];
    for (const name of portVars) {
        const val = parseInt(environment[name], 10);
        if (isNaN(val) || val < 1 || val > 65535) {
            logger.error(name + ' must be a valid port number (1-65535)');
            process.exit(1);
        }
    }
    // Refuse mainnet outright. This tool auto-mines and exposes an
    // unauthenticated send_funds endpoint by default; pointed at a live mainnet
    // node it would drain a funded wallet via sendtoaddress. regtest is the
    // intended target; testnet is tolerated only for authenticated faucet-style flows.
    // This label check is the cheap first gate; verifyNodeChain backs it at startup
    // with the node's own getblockchaininfo answer.
    const validNetworks = ['regtest', 'testnet'];
    if (!validNetworks.includes(network)) {
        logger.error(
            'NETWORK must resolve to one of: ' +
                validNetworks.join(', ') +
                ' (got: ' +
                environment.NETWORK +
                '). mainnet is refused.',
        );
        process.exit(1);
    }
    if (
        network === 'testnet' &&
        (typeof environment.MINER_API_KEY !== 'string' || environment.MINER_API_KEY.trim() === '')
    ) {
        logger.error(
            'MINER_API_KEY is required when NETWORK resolves to testnet because testnet miners are shared deployments.',
        );
        process.exit(1);
        return;
    }
    let nodeEndpoint;
    try {
        nodeEndpoint = parseNodeEndpoint(environment.NODE_URL, environment.NODE_PORT);
    } catch (err) {
        logger.error(err.message);
        process.exit(1);
        return;
    }
    const loopbackHosts = ['localhost', '127.0.0.1', '::1'];
    if (nodeEndpoint.scheme === 'http' && !loopbackHosts.includes(nodeEndpoint.host.toLowerCase())) {
        logger.warn(
            'WARNING: NODE_URL uses plaintext HTTP away from loopback (' +
                nodeEndpoint.host +
                '). Use NODE_URL=https://<host> behind a TLS proxy to encrypt RPC credentials.',
        );
    }
}

// Name the node chains each NETWORK label may run against, as getblockchaininfo
// reports them: 'test' for testnet3 and the LTC/DOGE testnets, 'testnet4' for
// Bitcoin Core 28+. Anything else, 'main' above all, is refused.
function chainMatchesNetwork(network, chain) {
    if (typeof chain !== 'string') return false;
    if (network === 'regtest') return chain === 'regtest';
    if (network === 'testnet') return chain === 'test' || /^testnet\d*$/.test(chain);
    return false;
}

// Refuse to start unless the node itself reports a chain matching NETWORK, failing
// closed on a mismatch and on a node that never answers: the label is operator-typed,
// and a funded mainnet node behind it would let send_funds spend real coins.
async function verifyNodeChain(
    connector,
    network,
    logger,
    { attempts = 30, intervalMs = 1000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
    let info = null;
    // Retry while the node warms up: it rejects RPC with -28 until it has loaded.
    for (let attempt = 1; attempt <= attempts && info === null; attempt++) {
        try {
            info = await connector.getBlockchainInfo();
        } catch (err) {
            if (attempt < attempts) await sleep(intervalMs);
        }
    }
    if (info === null) {
        logger.error(
            'Could not verify the node chain: getblockchaininfo failed ' + attempts + ' times. Refusing to start.',
        );
        process.exit(1);
        return;
    }
    const chain = info && info.chain;
    if (!chainMatchesNetwork(network, chain)) {
        logger.error(
            'Node reports chain ' +
                JSON.stringify(chain) +
                ' but NETWORK resolves to ' +
                network +
                '. mainnet and mismatched nodes are refused.',
        );
        process.exit(1);
        return;
    }
    logger.log('Verified node chain: ' + chain);
}

function createMiner(config) {
    return new XChainRegtestMiner(
        config.coinNetwork,
        config.nodeUrl,
        config.nodePort,
        config.nodeUser,
        config.nodePassword,
    );
}

function startMinerDetached(miner, logger) {
    miner.start().catch((err) => {
        logger.error('Miner failed to start: ' + (err && err.message ? err.message : err));
        process.exit(1);
    });
}

// A client-input error from the body parser (malformed JSON, oversized body) is
// answered as a JSON 4xx and logged as one line. Left to Express's default final
// handler it prints err.stack for every unauthenticated bad request.
function createBodyParseErrorHandler(logger) {
    return function bodyParseErrorHandler(err, req, res, next) {
        const status = err && Number.isInteger(err.status) ? err.status : null;
        if (status === null || status < 400 || status >= 500 || res.headersSent) {
            next(err);
            return;
        }
        if (logger && typeof logger.log === 'function') {
            logger.log('Rejected request body: ' + status + ' ' + (err.type || 'client error'));
        }
        const tooLarge = status === 413;
        res.status(status).json({
            jsonrpc: '2.0',
            id: null,
            error: {
                code: tooLarge ? -32600 : -32700,
                message: tooLarge ? 'Request body too large' : 'Invalid request body',
            },
        });
    };
}

// Turns the miner's origin setting into the cors package's origin option: unset
// or empty disables CORS, one origin or a comma list is an allowlist. A wildcard
// on a keyless miner would hand send_funds and invalidate_block to any web page,
// so it disables CORS instead and says so at boot.
function resolveCorsOrigin(raw, apiKey, logger) {
    if (raw == null) return false;
    const origins = String(raw)
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
    if (origins.length === 0) return false;
    if (origins.includes('*')) {
        if (apiKey) return '*';
        if (logger && typeof logger.warn === 'function') {
            logger.warn('MINER_CORS_ORIGIN wildcard ignored: CORS stays disabled while MINER_API_KEY is unset.');
        }
        return false;
    }
    // An array makes cors echo only a matching origin and omit the header for
    // every other page.
    return origins;
}

function createApiApp(logger, { corsOrigin, apiKey } = {}) {
    const app = express();
    app.use(helmet());
    app.use(bodyParser.json());
    app.use(cors({ origin: resolveCorsOrigin(corsOrigin, apiKey, logger) }));
    app.use(createBodyParseErrorHandler(logger));
    return app;
}

function listenApi(app, miner, apiPort, logger) {
    // Start the server. Hand the listening handle to the miner so its shutdown
    // handler can close it; without this, a registered SIGTERM listener suppresses
    // Node's default terminate and the still-listening server keeps the event loop
    // alive until docker's stop-grace SIGKILL.
    miner.apiServer = app.listen(apiPort, () => {
        logger.log('API listening on port ' + apiPort);
    });
}

function createStartApi({ config, environment, logger, createHealthController, mountJsonRpc, warnWhenApiIsOpen }) {
    return async function startApi() {
        validateEnvVars(environment, config.network, logger);

        const miner = createMiner(config);
        // Ask the node for its chain before anything reaches the wallet or opens
        // the API port: send_funds can move coins as soon as the port listens.
        await verifyNodeChain(miner.connector, config.network, logger);

        // Mine-empty heartbeat. An explicit IDLE_MINE_INTERVAL_MS (including "0")
        // is honored as-is; left unset, it defaults on so a rail that comes back
        // from a reboot with a funded wallet and an empty mempool still advances
        // height on its own instead of waiting on an unrelated transaction.
        const idleMineIntervalEnv = environment.IDLE_MINE_INTERVAL_MS;
        const idleMineIntervalMs =
            idleMineIntervalEnv === undefined ||
            idleMineIntervalEnv === null ||
            String(idleMineIntervalEnv).trim() === ''
                ? DEFAULT_STARTUP_IDLE_MINE_INTERVAL_MS
                : parseInt(idleMineIntervalEnv, 10);
        try {
            await miner.setIdleMineInterval(idleMineIntervalMs);
            miner.idleMineIntervalBootMs = idleMineIntervalMs;
        } catch (err) {
            logger.error('Invalid IDLE_MINE_INTERVAL_MS: ' + (err && err.message ? err.message : err));
            process.exit(1);
        }

        miner.nodeFlushIntervalMs = parseNodeFlushInterval(environment.NODE_FLUSH_INTERVAL_MS, logger);

        startMinerDetached(miner, logger);

        const app = createApiApp(logger, { corsOrigin: config.corsOrigin, apiKey: config.apiKey });
        warnWhenApiIsOpen();
        installAuthentication(app, config.apiKey, logger);
        const healthController = createHealthController(miner);
        const rpcMethods = createRpcMethods(miner, healthController.health);
        mountJsonRpc(app, rpcMethods);
        listenApi(app, miner, config.apiPort, logger);
    };
}

module.exports = {
    REQUIRED_ENV_VARS,
    parseNodeFlushInterval,
    chainMatchesNetwork,
    createApiApp,
    createMiner,
    createStartApi,
    listenApi,
    resolveCorsOrigin,
    startMinerDetached,
    validateEnvVars,
    verifyNodeChain,
};
