'use strict';

const { createApiKey, listApiKeys, revokeApiKey } = require('../../auth/api-keys').default;
const { getOrCreateAccountIdForUsername } = require('../../lib/accountLookup').default;
const { timestampToIso } = require('../../lib/dates');
const { ALL_SCOPES } = require('../../auth/oidc/scopes');

async function list(req, res, next) {
    try {
        const accountId = await getOrCreateAccountIdForUsername(req.session.user);
        const keys = accountId ? await listApiKeys(accountId) : [];
        res.json({
            keys: keys.map((k) => ({
                id: k.id,
                name: k.name,
                scope: k.scope,
                createdAt: timestampToIso(k.created_at),
                expiresAt: timestampToIso(k.expires_at),
                lastUsedAt: k.last_used_at ? timestampToIso(k.last_used_at) : null,
                revoked: !!k.revoked_at,
            })),
            availableScopes: ALL_SCOPES,
        });
    } catch (err) {
        next(err);
    }
}

async function create(req, res, next) {
    try {
        const accountId = await getOrCreateAccountIdForUsername(req.session.user);
        if (!accountId) {
            return res.status(400).json({ error: 'account_not_found', message: 'Could not resolve your account. Try logging in again.' });
        }

        const name = (req.body?.name || '').trim().slice(0, 128);
        if (!name) {
            return res.status(400).json({ error: 'invalid_request', message: 'Provide a name for the key.' });
        }

        const requestedScopes = (req.body?.scope || 'catalog:read').split(' ').filter((s) => ALL_SCOPES.includes(s));
        if (requestedScopes.length === 0) {
            return res.status(400).json({ error: 'invalid_scope', message: 'No valid scopes requested.' });
        }

        const requestedDays = Number(req.body?.expiresInDays);
        const expiresInDays = Number.isFinite(requestedDays) ? Math.min(Math.max(Math.trunc(requestedDays), 1), 365) : 90;

        const { id, fullKey } = await createApiKey({
            accountId,
            name,
            scope: requestedScopes.join(' '),
            expiresInDays,
        });
        // Shown once - never persisted or logged in plaintext (only its HMAC
        // is stored, see src/auth/api-keys/index.js). Returned in the POST
        // response body rather than a redirect query string for the same
        // reason webhook secrets are (see webhooksController.create): a URL
        // lands in access logs, browser history, and Referer headers.
        res.status(201).json({ id, key: fullKey });
    } catch (err) {
        next(err);
    }
}

async function remove(req, res, next) {
    try {
        const accountId = await getOrCreateAccountIdForUsername(req.session.user);
        if (accountId) await revokeApiKey(req.params.id, accountId);
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
}

module.exports = { list, create, remove };
