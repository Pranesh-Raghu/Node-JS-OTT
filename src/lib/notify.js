const config = require('../config');
const logger = require('../logger');

const EMAILJS_ENDPOINT = 'https://api.emailjs.com/api/v1.0/email/send';

/**
 * Sends a "someone signed in / signed up" notification email via EmailJS.
 *
 * Fire-and-forget by design: a notification-service outage must never break
 * login or signup, so every failure path here logs and returns rather than
 * throwing. Callers should not await this on the response-critical path.
 *
 * @param {Object} params
 * @param {'login'|'signup'|'google'} params.event - which auth flow fired this.
 * @param {string} [params.email] - the account's email, if known.
 * @param {string} [params.username] - the account's username, if known.
 * @returns {Promise<void>}
 */
async function notifySignInEvent({ event, email, username }) {
    const { EMAILJS_SERVICE_ID, EMAILJS_TEMPLATE_ID, EMAILJS_PUBLIC_KEY, EMAILJS_PRIVATE_KEY, NOTIFY_EMAIL } = config;

    if (!EMAILJS_SERVICE_ID || !EMAILJS_TEMPLATE_ID || !EMAILJS_PUBLIC_KEY) {
        logger.debug('EmailJS not configured - skipping sign-in/sign-up notification');
        return;
    }

    const EVENT_LABELS = { login: 'sign-in', signup: 'sign-up', google: 'Google sign-in' };
    const label = EVENT_LABELS[event] || event;

    const payload = {
        service_id: EMAILJS_SERVICE_ID,
        template_id: EMAILJS_TEMPLATE_ID,
        user_id: EMAILJS_PUBLIC_KEY,
        // Required for server-to-server sends - see the EMAILJS_PRIVATE_KEY
        // comment in src/config/index.js for why.
        accessToken: EMAILJS_PRIVATE_KEY,
        // The template's own settings hardcode "To Email" to
        // praneshtaker@gmail.com and read `name`/`email` for the envelope
        // From Name / Reply-To. `from_name`/`from_email`/`subject`/
        // `message` are separate placeholders used inside the body text,
        // and `title` feeds the Subject header ("Contact Us: {{title}}").
        // to_email is included for completeness but the template ignores
        // it since the recipient is fixed on EmailJS's side.
        template_params: {
            to_email: NOTIFY_EMAIL,
            name: username || 'Unknown user',
            email: email || 'unknown@comics-tv.local',
            from_name: username || 'Unknown user',
            from_email: email || 'unknown@comics-tv.local',
            title: `Comics TV ${label}: ${email || username || 'unknown'}`,
            subject: `Comics TV ${label}: ${email || username || 'unknown'}`,
            message: `A ${label} just happened on Comics TV.\n\nUser: ${username || 'unknown'}\nEmail: ${email || 'unknown'}\nEvent: ${event}\nTime: ${new Date().toISOString()}`,
        },
    };

    try {
        const res = await fetch(EMAILJS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            logger.warn({ status: res.status, body, event }, 'EmailJS notification failed');
        }
    } catch (err) {
        logger.warn({ err, event }, 'EmailJS notification request failed');
    }
}

module.exports = { notifySignInEvent };
