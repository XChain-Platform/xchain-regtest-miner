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

'use strict';

function invalidNodeUrl() {
    return new Error(
        'Invalid NODE_URL: use a bare host or an http:// or https:// host; set the port and credentials separately',
    );
}

function parseNodeEndpoint(nodeUrl, port) {
    const raw = String(nodeUrl).trim();
    if (raw === '') throw invalidNodeUrl();
    const schemeMatch = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i);
    let scheme = 'http';
    let host = raw;
    if (schemeMatch) {
        scheme = schemeMatch[1].toLowerCase();
        if (scheme !== 'http' && scheme !== 'https') throw invalidNodeUrl();
        host = raw.slice(schemeMatch[0].length);
    }

    let urlHost = host;
    if (host === '::1') {
        urlHost = '[::1]';
    } else if (/^\[[0-9a-f:.]+\]$/i.test(host)) {
        host = host.slice(1, -1);
        urlHost = '[' + host + ']';
    } else if (!/^[a-z0-9_.-]+$/i.test(host)) {
        throw invalidNodeUrl();
    }

    return { scheme, host, url: scheme + '://' + urlHost + ':' + port };
}

module.exports = { parseNodeEndpoint };
