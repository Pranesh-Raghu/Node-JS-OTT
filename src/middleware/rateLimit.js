const rateLimit = require('express-rate-limit');

// In-memory store: fine for a single-process deployment. Swap for
// rate-limit-redis the moment there's more than one instance.
const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: true,
    legacyHeaders: false,
});

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many attempts, please try again later.',
});

// Covers /oauth/authorize, /oauth/consent, and /oauth/token: looser than
// authLimiter because legitimate MCP clients hit /oauth/token roughly every
// 10 minutes per session (access tokens are short-lived) and a user can have
// several MCP clients/sessions active at once - 10/15min would false-positive
// on normal use. Still bounds credential-stuffing/code-guessing attempts far
// below the 300/15min generic globalLimiter.
const oauthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many requests, please try again later.',
});

// /oauth/register (Dynamic Client Registration) takes no auth at all by
// design (RFC 7591 open registration) - the only thing standing between it
// and registration-spam/resource exhaustion is rate limiting, so this stays
// tighter than oauthLimiter.
const oauthRegisterLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Too many registration attempts, please try again later.',
});

module.exports = { globalLimiter, authLimiter, oauthLimiter, oauthRegisterLimiter };
