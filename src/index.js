import { PORT } from './config';
import { info, error, warn } from './logger';
import { createApp } from './app';
import { pool } from './db/pool';
import { deliverPendingWebhooks } from './webhooks/deliver';

const app = createApp();
const server = app.listen(PORT, () => {
    info(`Server listening on http://localhost:${PORT}`);
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// Not a general job queue -- just a periodic poll of due webhook_deliveries
// rows. See src/webhooks/deliver.js for the retry/backoff/circuit-breaker
// logic.
const webhookDeliveryInterval = setInterval(() => {
    deliverPendingWebhooks().catch((err) => {
        error({ err }, 'webhook delivery sweep failed');
    });
}, 30_000);
webhookDeliveryInterval.unref();

let shuttingDown = false;

async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    info(`Received ${signal}, shutting down gracefully`);
    clearInterval(webhookDeliveryInterval);

    server.close(async (err) => {
        if (err) {
            error({ err }, 'Error while closing HTTP server');
        }
        try {
            await pool.end();
        } catch (poolErr) {
            error({ err: poolErr }, 'Error while closing DB pool');
        }
        process.exit(err ? 1 : 0);
    });

    setTimeout(() => {
        warn('Forcing shutdown after timeout');
        process.exit(1);
    }, 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
    error({ err }, 'Unhandled promise rejection');
});
process.on('uncaughtException', (err) => {
    error({ err }, 'Uncaught exception');
    process.exit(1);
});
