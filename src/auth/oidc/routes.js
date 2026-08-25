const express = require('express');
const crypto = require('crypto');
const { ulid } = require('ulid');
const { decodeJwt } = require('jose');
const { pool, withTransaction } = require('../../db/pool').default;
const { findClient, registerClient } = require('./clients').default;
const { isValidRedirectUri } = require('./redirectUri').default;
const { isValidChallenge, verifyPkce } = require('./pkce').default;
const { intersectScopes } = require('./scopes');
const { getJwks, signAccessToken } = require('./keys').default;
const { safeRedirect } = require('../../lib/safeRedirect');

const router = express.Router();
const ISSUER = process.env.OAUTH_ISSUER || 'http://localhost:1000';
const RESOURCE_ID = process.env.MCP_RESOURCE_ID || `${ISSUER}/mcp`;

// RFC 8707 audience restriction: a client can only ask for an access token
// scoped to a `resource` this authorization server actually knows about, not
// an arbitrary string it happens to send. Without this, an `aud` claim of
// the client's choosing gets minted into the token unchecked (harmless today
// since requireBearerAuth pins `audience: RESOURCE_ID` on verification, but
// an audience-confusion vector the moment a second resource server trusts
// this issuer).
const ALLOWED_RESOURCES = new Set(
    [RESOURCE_ID, ...(process.env.OAUTH_ALLOWED_RESOURCES || '').split(',').map((s) => s.trim())].filter(Boolean)
);

function isValidResource(resource) {
    if (!resource) return true; // optional; signAccessToken falls back to RESOURCE_ID
    return ALLOWED_RESOURCES.has(resource);
}

function hashCode(code) {
    return crypto.createHash('sha256').update(code).digest();
}

// --- Discovery ---

router.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        revocation_endpoint: `${ISSUER}/oauth/revoke`,
        registration_endpoint: `${ISSUER}/oauth/register`,
        jwks_uri: `${ISSUER}/oauth/jwks`,
        scopes_supported: ['catalog:read', 'watchlist:read', 'watchlist:write'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
    });
});

router.get('/oauth/jwks', async (req, res, next) => {
    try {
        res.set('Cache-Control', 'public, max-age=300');
        res.json(await getJwks());
    } catch (err) {
        next(err);
    }
});

function protectedResourceDoc(req, res) {
    res.json({
        resource: RESOURCE_ID,
        authorization_servers: [ISSUER],
        scopes_supported: ['catalog:read', 'watchlist:read', 'watchlist:write'],
        bearer_methods_supported: ['header'],
    });
}
router.get('/.well-known/oauth-protected-resource/mcp', protectedResourceDoc);
router.get('/.well-known/oauth-protected-resource', protectedResourceDoc);

// --- Authorize ---

router.get('/oauth/authorize', async (req, res, next) => {
    try {
        const { client_id: clientId, redirect_uri: redirectUri, response_type: responseType,
            code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod,
            scope, state, resource } = req.query;

        const client = clientId ? await findClient(clientId) : null;
        if (!client) {
            return res.status(400).render('oauth/error', { message: 'Unknown client_id' });
        }
        if (!isValidRedirectUri(redirectUri, client.redirectUris)) {
            // Never redirect on redirect_uri mismatch — see plan §5.1.
            return res.status(400).render('oauth/error', { message: 'redirect_uri does not match any registered value' });
        }

        // Only past this point is redirectUri a trusted sink.
        const errorRedirect = (error, description) => {
            const url = new URL(redirectUri);
            url.searchParams.set('error', error);
            if (description) url.searchParams.set('error_description', description);
            if (state) url.searchParams.set('state', state);
            url.searchParams.set('iss', ISSUER);
            return res.redirect(url.toString());
        };

        if (responseType !== 'code') return errorRedirect('unsupported_response_type');
        if (!client.grantTypes.includes('authorization_code')) {
            return errorRedirect('unauthorized_client', 'Client is not registered for the authorization_code grant');
        }
        if (codeChallengeMethod !== 'S256') return errorRedirect('invalid_request', 'code_challenge_method must be S256');
        if (!isValidChallenge(codeChallenge)) return errorRedirect('invalid_request', 'invalid code_challenge');
        if (!state) return errorRedirect('invalid_request', 'state is required');
        if (!isValidResource(resource)) return errorRedirect('invalid_target', 'resource is not registered for this authorization server');

        const requestedScopes = intersectScopes(scope || 'catalog:read', new Set(client.scope.split(' ')));
        if (requestedScopes.length === 0) return errorRedirect('invalid_scope');

        // Single source of truth for what gets consented to: stashed in the
        // session here (server-validated) and read back verbatim by POST
        // /oauth/consent, which never trusts its own request body for these
        // fields - a tampered consent-form submission can no longer mint a
        // code with a different scope/challenge than what was actually
        // presented to the user on this page.
        req.session.pendingAuthRequest = {
            clientId,
            redirectUri,
            codeChallenge,
            scope: requestedScopes.join(' '),
            state,
            resource: resource || null,
        };

        if (!req.session.user) {
            return res.redirect(`/login?redirectTo=${encodeURIComponent('/oauth/consent')}`);
        }

        res.render('oauth/consent', {
            clientName: client.clientName,
            redirectUri,
            scopes: requestedScopes,
            isLoopback: /^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost)/.test(redirectUri),
            formAction: '/oauth/consent',
            csrfToken: res.locals.csrfToken,
        });
    } catch (err) {
        next(err);
    }
});

router.get('/oauth/consent', (req, res) => {
    // Reached via /login?redirectTo=/oauth/consent after auth; resume from session.
    const pending = req.session.pendingAuthRequest;
    if (!pending) return res.status(400).send('No pending authorization request');
    res.redirect(`/oauth/authorize?client_id=${encodeURIComponent(pending.clientId)}&redirect_uri=${encodeURIComponent(pending.redirectUri)}&response_type=code&code_challenge=${encodeURIComponent(pending.codeChallenge)}&code_challenge_method=S256&scope=${encodeURIComponent(pending.scope)}&state=${encodeURIComponent(pending.state)}${pending.resource ? `&resource=${encodeURIComponent(pending.resource)}` : ''}`);
});

router.post('/oauth/consent', async (req, res, next) => {
    try {
        if (!req.session.user) return res.status(401).send('Not logged in');

        // Deliberately NOT read from req.body: every one of these fields was
        // already validated (grant type, redirect_uri, PKCE challenge shape,
        // scope intersected against the client's allowed scopes, resource
        // allowlist) by GET /oauth/authorize before it stashed this object in
        // the session. Trusting req.body here instead let a tampered consent
        // POST mint a code (and later an access token) for a broader scope
        // or a different code_challenge than what the user actually saw on
        // the consent page - csrf-sync only proves the POST came from this
        // origin, not that its field values are the ones rendered.
        const pending = req.session.pendingAuthRequest;
        if (!pending) return res.status(400).send('No pending authorization request');
        const { clientId, redirectUri, codeChallenge, scope, state, resource } = pending;

        const client = await findClient(clientId);
        if (!client || !isValidRedirectUri(redirectUri, client.redirectUris)) {
            return res.status(400).send('Invalid request');
        }

        const [accountRows] = await pool.execute('SELECT id FROM accounts WHERE username = ?', [req.session.user]);
        if (accountRows.length === 0) return res.status(400).send('Account not found');
        const accountId = accountRows[0].id;

        const code = crypto.randomBytes(32).toString('base64url');
        await pool.execute(
            `INSERT INTO oauth_authorization_codes
               (code_hash, client_id, account_id, redirect_uri, code_challenge, scope, resource, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NOW() + INTERVAL '60 seconds')`,
            [hashCode(code), clientId, accountId, redirectUri, codeChallenge, scope, resource || null]
        );
        delete req.session.pendingAuthRequest; // one-shot: a code has been minted from it

        const url = new URL(redirectUri);
        url.searchParams.set('code', code);
        url.searchParams.set('state', state);
        url.searchParams.set('iss', ISSUER);
        res.redirect(url.toString());
    } catch (err) {
        next(err);
    }
});

// --- Token ---

router.post('/oauth/token', express.urlencoded({ extended: false }), async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
        const { grant_type: grantType } = req.body;

        if (grantType === 'authorization_code') {
            const { code, redirect_uri: redirectUri, client_id: clientId, code_verifier: codeVerifier } = req.body;
            if (!code || !codeVerifier || !clientId) {
                return res.status(400).json({ error: 'invalid_request' });
            }

            const client = await findClient(clientId);
            if (!client || !client.grantTypes.includes('authorization_code')) {
                return res.status(400).json({ error: 'unauthorized_client' });
            }

            const codeHash = hashCode(code);
            const [updateResult] = await pool.execute(
                `UPDATE oauth_authorization_codes SET consumed_at = NOW()
                 WHERE code_hash = ? AND consumed_at IS NULL AND expires_at > NOW()`,
                [codeHash]
            );

            if (updateResult.affectedRows === 0) {
                // Replay or unknown/expired code. If it exists and was already
                // consumed, that's a replay: revoke the token family that
                // descended from it (family_id is backfilled onto the code
                // row right after that family is created below), the same
                // way the refresh_token branch below revokes on reuse.
                const [replayedRows] = await pool.execute(
                    'SELECT consumed_at, family_id FROM oauth_authorization_codes WHERE code_hash = ?',
                    [codeHash]
                );
                const replayed = replayedRows[0];
                if (replayed?.consumed_at && replayed.family_id) {
                    await pool.execute(
                        "UPDATE oauth_token_families SET revoked_at = NOW(), revoked_reason = 'code_replay' WHERE family_id = ?",
                        [replayed.family_id]
                    );
                }
                return res.status(400).json({ error: 'invalid_grant' });
            }

            const [codeRows] = await pool.execute(
                'SELECT * FROM oauth_authorization_codes WHERE code_hash = ?',
                [codeHash]
            );
            const codeRow = codeRows[0];
            // client_id/redirect_uri are VARBINARY columns; mysql2 returns
            // them as Buffers, not strings, so they must be stringified
            // before comparison or this always fails even on a match.
            if (codeRow.client_id.toString() !== clientId || codeRow.redirect_uri.toString() !== redirectUri) {
                return res.status(400).json({ error: 'invalid_grant' });
            }
            if (!verifyPkce(codeVerifier, codeRow.code_challenge.toString())) {
                return res.status(400).json({ error: 'invalid_grant' });
            }

            const familyId = ulid();
            await pool.execute(
                `INSERT INTO oauth_token_families (family_id, client_id, account_id, resource, scope, absolute_expires_at)
                 VALUES (?, ?, ?, ?, ?, NOW() + INTERVAL '30 days')`,
                [familyId, clientId, codeRow.account_id, codeRow.resource, codeRow.scope]
            );
            // Link the code back to the family it produced, so a later
            // replay of this same code (see the `affectedRows === 0` branch
            // above) can find and revoke it.
            await pool.execute(
                'UPDATE oauth_authorization_codes SET family_id = ? WHERE code_hash = ?',
                [familyId, codeHash]
            );

            const refreshToken = crypto.randomBytes(32).toString('base64url');
            await pool.execute(
                `INSERT INTO oauth_refresh_tokens (token_hash, family_id, expires_at)
                 VALUES (?, ?, NOW() + INTERVAL '14 days')`,
                [crypto.createHash('sha256').update(refreshToken).digest(), familyId]
            );

            const jti = ulid();
            const accessToken = await signAccessToken({
                sub: `user:${codeRow.account_id}`,
                aud: codeRow.resource || RESOURCE_ID,
                clientId,
                scope: codeRow.scope,
                jti,
            });

            return res.json({
                access_token: accessToken,
                token_type: 'Bearer',
                expires_in: 600,
                refresh_token: refreshToken,
                scope: codeRow.scope,
            });
        }

        if (grantType === 'refresh_token') {
            const { refresh_token: refreshToken, client_id: clientId } = req.body;
            if (!refreshToken) return res.status(400).json({ error: 'invalid_request' });

            const tokenHash = crypto.createHash('sha256').update(refreshToken).digest();
            const result = await withTransaction(async (conn) => {
                const [updateResult] = await conn.execute(
                    `UPDATE oauth_refresh_tokens SET rotated_at = NOW()
                     WHERE token_hash = ? AND rotated_at IS NULL AND expires_at > NOW()`,
                    [tokenHash]
                );
                if (updateResult.affectedRows === 0) {
                    // Could be replay of an already-rotated token: revoke the family.
                    const [existing] = await conn.execute(
                        'SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = ?',
                        [tokenHash]
                    );
                    if (existing.length > 0) {
                        await conn.execute(
                            "UPDATE oauth_token_families SET revoked_at = NOW(), revoked_reason = 'refresh_reuse' WHERE family_id = ?",
                            [existing[0].family_id]
                        );
                    }
                    return null;
                }
                const [rows] = await conn.execute(
                    'SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?',
                    [tokenHash]
                );
                const row = rows[0];
                const [familyRows] = await conn.execute(
                    'SELECT * FROM oauth_token_families WHERE family_id = ?',
                    [row.family_id]
                );
                const family = familyRows[0];
                if (!family) return null;
                family.client_id = family.client_id.toString();
                if (family.revoked_at || family.client_id !== clientId) return null;

                // A client registered with only grant_types: ['authorization_code']
                // (or since deregistered/reconfigured after the family was
                // created) must not be able to keep itself alive via refresh -
                // this was never checked before, so any client could refresh
                // regardless of its registered grant_types.
                const client = await findClient(clientId);
                if (!client || !client.grantTypes.includes('refresh_token')) return null;

                const newRefreshToken = crypto.randomBytes(32).toString('base64url');
                await conn.execute(
                    `INSERT INTO oauth_refresh_tokens (token_hash, family_id, expires_at)
                     VALUES (?, ?, NOW() + INTERVAL '14 days')`,
                    [crypto.createHash('sha256').update(newRefreshToken).digest(), family.family_id]
                );
                return { family, newRefreshToken };
            });

            if (!result) return res.status(400).json({ error: 'invalid_grant' });

            const jti = ulid();
            const accessToken = await signAccessToken({
                sub: `user:${result.family.account_id}`,
                aud: result.family.resource || RESOURCE_ID,
                clientId: result.family.client_id,
                scope: result.family.scope,
                jti,
            });

            return res.json({
                access_token: accessToken,
                token_type: 'Bearer',
                expires_in: 600,
                refresh_token: result.newRefreshToken,
                scope: result.family.scope,
            });
        }

        res.status(400).json({ error: 'unsupported_grant_type' });
    } catch (err) {
        next(err);
    }
});

// --- Revocation (RFC 7009) ---
//
// Public clients here (token_endpoint_auth_method: 'none') have no secret to
// authenticate a revoke call with, so client_id is required and checked
// against the token's own owner before anything is revoked - otherwise
// anyone who obtained a token string (e.g. from a log line) could revoke a
// different client's session by guessing/copying it. Per RFC 7009 §2.2, an
// invalid/unknown/mismatched token still returns 200: this endpoint never
// reveals whether a given token exists.
router.post('/oauth/revoke', express.urlencoded({ extended: false }), async (req, res, next) => {
    try {
        const { token, token_type_hint: hint, client_id: clientId } = req.body;
        if (!token || !clientId) return res.status(400).json({ error: 'invalid_request' });

        if (hint !== 'access_token') {
            const tokenHash = crypto.createHash('sha256').update(token).digest();
            const [rows] = await pool.execute(
                `SELECT f.family_id, f.client_id FROM oauth_refresh_tokens rt
                 JOIN oauth_token_families f ON f.family_id = rt.family_id
                 WHERE rt.token_hash = ?`,
                [tokenHash]
            );
            if (rows.length > 0 && rows[0].client_id.toString() === clientId) {
                await pool.execute(
                    "UPDATE oauth_token_families SET revoked_at = NOW(), revoked_reason = 'client_revoked' WHERE family_id = ? AND revoked_at IS NULL",
                    [rows[0].family_id]
                );
                return res.status(200).end();
            }
            if (hint === 'refresh_token') return res.status(200).end();
        }

        // Not a (matched) refresh token - try it as an access token. These
        // are stateless JWTs, so "revoke" means recording the jti in
        // revoked_jti (see keys.js's verifyAccessToken) rather than deleting
        // anything; the signature itself stays valid until it naturally
        // expires, but requireBearerAuth will reject it from here on.
        try {
            const payload = decodeJwt(token);
            if (payload.client_id === clientId && payload.jti) {
                const expiresAt = payload.exp ? new Date(payload.exp * 1000) : new Date(Date.now() + 10 * 60 * 1000);
                await pool.execute('INSERT INTO revoked_jti (jti, expires_at) VALUES (?, ?) ON CONFLICT (jti) DO NOTHING', [
                    payload.jti,
                    expiresAt,
                ]);
            }
        } catch {
            // Malformed or foreign token - RFC 7009 still says 200.
        }
        res.status(200).end();
    } catch (err) {
        next(err);
    }
});

// --- DCR ---

router.post('/oauth/register', express.json(), async (req, res, next) => {
    try {
        const client = await registerClient({
            clientName: req.body.client_name,
            redirectUris: req.body.redirect_uris,
            grantTypes: req.body.grant_types,
            scope: req.body.scope,
        });
        res.status(201).json({
            ...client,
            client_id_issued_at: Math.floor(Date.now() / 1000),
        });
    } catch (err) {
        if (err.oauthError) {
            return res.status(400).json({ error: err.oauthError });
        }
        next(err);
    }
});

module.exports = router;
