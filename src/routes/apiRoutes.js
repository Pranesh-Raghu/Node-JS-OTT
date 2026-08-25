// JSON API for the React SPA (client/). Every controller here delegates to
// an existing service/repo - no new business logic lives in this layer.
// Mounted after attachCsrfToken/attachViewHelpers in src/app.js, so
// res.locals.csrfToken and res.locals.theme are already populated.
import { Router } from 'express';
import { getSession } from '../controllers/api/sessionController';
import { searchMovies } from '../controllers/catalogController';
import { getTitle, getPlayable, getCatalogPage } from '../controllers/api/catalogController';
import { list, add, remove, importFromClient } from '../controllers/api/watchlistController';
import { listSessions, revokeSession, revokeAllSessions } from '../controllers/api/sessionsController';
import { list as _list, create, toggle, remove as _remove } from '../controllers/api/webhooksController';
import { list as __list, create as _create, remove as __remove } from '../controllers/api/apiKeysController';
import { uploadAvatar, removeAvatar } from '../controllers/api/profileController';
import { listTitles, addMovie, uploadVideo } from '../controllers/api/adminController';
import { setThemeCookie } from '../lib/theme';
import { requireFgaPermission } from '../authz/middleware';
import { requireApiLogin, requireApiAdmin } from '../middleware/requireApiAuth';

const router = Router();

router.get('/api/session', getSession);

// Relocated from catalogRoutes.js for coherence - same controller
// function, same behavior (deliberately no auth guard: published catalog
// search is public). GET is exempt from CSRF by csrf-sync's default
// ignoredMethods regardless of the /api/* exemption removed from
// src/middleware/csrf.js.
router.get('/api/search', searchMovies);

// Same two guards as the shell route for the same :id
// (src/routes/catalogRoutes.js) - can_discover fails open (tier: 'browse')
// so an FGA outage doesn't take catalog browsing down, can_play fails
// closed (tier: 'strict') since it gates paid content.
router.get(
    '/api/titles/:id',
    requireFgaPermission('can_discover', (req) => `title:${req.params.id}`, { tier: 'browse', json: true }),
    getTitle
);
router.get(
    '/api/titles/:id/playable',
    requireApiLogin,
    requireFgaPermission('can_play', (req) => `title:${req.params.id}`, { tier: 'strict', json: true }),
    getPlayable
);

router.post('/api/theme', (req, res) => {
    const value = setThemeCookie(res, req.body?.theme);
    res.json({ theme: value });
});

router.get('/api/catalog', getCatalogPage);

router.get('/api/watchlist', requireApiLogin, list);
router.post('/api/watchlist', requireApiLogin, add);
router.delete('/api/watchlist/:titleId', requireApiLogin, remove);
router.post('/api/watchlist/import', requireApiLogin, importFromClient);

router.get('/api/account/sessions', requireApiLogin, listSessions);
router.delete('/api/account/sessions/:sessionId', requireApiLogin, revokeSession);
router.delete('/api/account/sessions', requireApiLogin, revokeAllSessions);

router.get('/api/account/webhooks', requireApiLogin, _list);
router.post('/api/account/webhooks', requireApiLogin, create);
router.post('/api/account/webhooks/:id/toggle', requireApiLogin, toggle);
router.delete('/api/account/webhooks/:id', requireApiLogin, _remove);

// Lets a logged-in user mint/revoke a `ctv_live_...` API key for MCP bearer
// auth (src/auth/principal.js) - createApiKey previously had no caller
// anywhere in the app.
router.get('/api/account/api-keys', requireApiLogin, __list);
router.post('/api/account/api-keys', requireApiLogin, _create);
router.delete('/api/account/api-keys/:id', requireApiLogin, __remove);

// avatarUploadMiddleware (mounted on '/api/account/avatar' in src/app.js)
// runs before this router for that path - see its own comment for why it
// has to be mounted directly in app.js rather than chained here.
router.post('/api/account/avatar', requireApiLogin, uploadAvatar);
router.delete('/api/account/avatar', requireApiLogin, removeAvatar);

router.get('/api/admin/titles', requireApiAdmin, listTitles);
router.post(
    '/api/admin/titles',
    requireApiAdmin,
    requireFgaPermission('can_create_title', () => 'platform:comics_tv', { tier: 'strict', admin: true, json: true }),
    addMovie
);
router.post(
    '/api/admin/video-assets',
    requireApiAdmin,
    // Matches the fix already applied to the EJS route
    // (src/routes/adminRoutes.js) - can_publish_title, not just an admin
    // session, gates attaching a playable video asset.
    requireFgaPermission('can_publish_title', () => 'platform:comics_tv', { tier: 'strict', admin: true, json: true }),
    uploadVideo
);

export default router;
