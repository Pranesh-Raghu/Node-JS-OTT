import { Router } from 'express';
import { showAdminLogin, handleAdminLogin, handleAdminLogout } from '../controllers/authController';
import { requireAdminLogin } from '../middleware/requireLogin';
import { serveSpa } from '../lib/serveSpa';

const router = Router();

router.get('/login', showAdminLogin);
router.post('/login', handleAdminLogin);
router.get('/logout', handleAdminLogout);
// Migrated to React - requireAdminLogin stays on the shell route itself
// (see the migration plan: an unauthenticated visitor must still get a
// redirect to /admin/login, not a rendered admin UI skeleton that just
// fails its API calls). add-movie/upload-video moved to
// src/routes/apiRoutes.js, with the same two guards
// (requireAdminLogin's JSON equivalent + both FGA relations) intact.
router.get('/', requireAdminLogin, serveSpa);

export default router;
