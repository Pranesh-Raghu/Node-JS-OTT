const crypto = require('crypto');
const { pool } = require('../../db/pool');

// HMAC-SHA256 with a server-side pepper, not bcrypt/argon2id. The key
// already carries 128 bits of CSPRNG entropy, so a slow KDF buys no security
// margin while costing real availability (bcrypt ~100ms/verify on a
// verified-every-request path is a CPU-exhaustion DoS lever).
const PEPPER = process.env.API_KEY_PEPPER || 'dev-only-pepper-change-me';

function generateKey() {
    const random = crypto.randomBytes(16);
    const keyIdBytes = crypto.randomBytes(6);
    const keyId = keyIdBytes.toString('base64url');
    const fullKey = `ctv_live_${keyId}_${random.toString('base64url')}`;
    return { fullKey, keyIdBytes };
}

function hmac(fullKey) {
    return crypto.createHmac('sha256', PEPPER).update(fullKey).digest();
}

async function createApiKey({ accountId, name, scope, expiresInDays = 90 }) {
    const { fullKey, keyIdBytes } = generateKey();
    // key_id is BYTEA (see migrations/20260730000003_oauth.js) - insert the
    // raw random bytes, not their base64url string form, so the stored value
    // matches the column's actual type instead of being the ASCII encoding
    // of the string.
    const [rows] = await pool.execute(
        `INSERT INTO api_keys (key_id, secret_hmac, owner_account_id, name, scope, expires_at)
         VALUES (?, ?, ?, ?, ?, NOW() + (?::numeric * INTERVAL '1 day'))
         RETURNING id`,
        [keyIdBytes, hmac(fullKey), accountId, name, scope || 'catalog:read', expiresInDays]
    );
    return { id: rows[0].id, fullKey }; // fullKey shown once
}

async function listApiKeys(accountId) {
    const [rows] = await pool.execute(
        `SELECT id, name, scope, expires_at, last_used_at, revoked_at, created_at
         FROM api_keys WHERE owner_account_id = ? ORDER BY created_at DESC`,
        [accountId]
    );
    return rows;
}

async function revokeApiKey(id, accountId) {
    await pool.execute(`UPDATE api_keys SET revoked_at = NOW() WHERE id = ? AND owner_account_id = ? AND revoked_at IS NULL`, [
        id,
        accountId,
    ]);
}

async function verifyApiKey(fullKey) {
    if (!fullKey || !fullKey.startsWith('ctv_live_')) return null;
    const [rows] = await pool.execute(
        `SELECT * FROM api_keys WHERE secret_hmac = ? AND revoked_at IS NULL AND expires_at > NOW()`,
        [hmac(fullKey)]
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    // Fire-and-forget, not on the critical path.
    pool.execute('UPDATE api_keys SET last_used_at = NOW() WHERE id = ?', [row.id]).catch(() => {});
    return { accountId: row.owner_account_id, scope: row.scope, keyId: row.key_id };
}

module.exports = { createApiKey, verifyApiKey, listApiKeys, revokeApiKey };
