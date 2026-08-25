import { Router } from 'express';
import { showLogin, handleLogin, showSignup, handleSignup, handleLogout, startGoogleLogin, handleGoogleCallback } from '../controllers/authController';

const router = Router();

router.get('/login', showLogin);
router.post('/login', handleLogin);
router.get('/signup', showSignup);
router.post('/signup', handleSignup);
router.get('/logout', handleLogout);
router.get('/auth/google', startGoogleLogin);
router.get('/auth/google/callback', handleGoogleCallback);

export default router;
