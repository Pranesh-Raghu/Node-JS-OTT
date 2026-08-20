// override: true - this machine's shell profile exports a DATABASE_URL for
// an unrelated project, which would otherwise silently take precedence over
// this project's own .env (dotenv, by default, never overwrites a variable
// that's already set in process.env).
require('dotenv').config({ override: true });
const { z } = require('zod');

const schema = z
    .object({
        NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
        PORT: z.coerce.number().int().positive().default(1000),
        // Single connection string (matches the Expense_tracker project's
        // pattern) rather than discrete DB_HOST/USER/PASS/NAME - this is what
        // free external Postgres hosts (Neon, Supabase) hand you, and it's one
        // fewer thing to get wrong assembling by hand.
        DATABASE_URL: z.string().min(1),
        SESSION_SECRET: z.string().min(16, 'SESSION_SECRET must be at least 16 characters'),
        LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
        // These three all have hardcoded 'dev-only-...-change-me' fallbacks
        // at their point of use (src/auth/oidc/keys.js, src/auth/oidc/routes.js,
        // src/auth/api-keys/index.js) so local dev works with zero setup. The
        // superRefine below turns that same fallback into a hard startup
        // failure once NODE_ENV=production, so a misconfigured deploy can't
        // silently sign OAuth tokens/API keys with a publicly-known secret.
        OAUTH_ISSUER: z.string().optional(),
        SIGNING_KEY_ENCRYPTION_KEY: z.string().optional(),
        API_KEY_PEPPER: z.string().optional(),
        // Optional comma-separated allowlist of extra `resource` values the
        // OAuth authorization server will mint access tokens for, beyond the
        // MCP server's own resource ID (RFC 8707 audience restriction) - see
        // src/auth/oidc/routes.js.
        OAUTH_ALLOWED_RESOURCES: z.string().optional(),
        // EmailJS (emailjs.com) credentials for the sign-in/sign-up
        // notification email - see src/lib/notify.js. All optional: with
        // any of them missing, notify.js logs and skips sending rather than
        // failing the auth flow that triggered it.
        EMAILJS_SERVICE_ID: z.string().optional(),
        EMAILJS_TEMPLATE_ID: z.string().optional(),
        EMAILJS_PUBLIC_KEY: z.string().optional(),
        // EmailJS's REST API normally trusts the browser's Origin header to
        // authorize a send; a server-side call has no such header, so it
        // must present this private key (their "accessToken") instead.
        EMAILJS_PRIVATE_KEY: z.string().optional(),
        // Where sign-in/sign-up notifications are sent. Defaulted rather
        // than required so the notification feature stays fully optional.
        NOTIFY_EMAIL: z.string().default('praneshtaker@gmail.com'),
    })
    .superRefine((env, ctx) => {
        if (env.NODE_ENV !== 'production') return;
        for (const key of ['OAUTH_ISSUER', 'SIGNING_KEY_ENCRYPTION_KEY', 'API_KEY_PEPPER']) {
            if (!env[key]) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is required in production` });
            }
        }
    });

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
    console.error('Invalid environment configuration:');
    for (const issue of parsed.error.issues) {
        console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
    }
    process.exit(1);
}

module.exports = Object.freeze(parsed.data);
