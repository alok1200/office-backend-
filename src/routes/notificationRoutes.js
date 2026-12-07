import express from 'express';
import { authenticateUser } from '../middleware/auth.js';
import { getMyNotifications, markNotificationAsRead, markAllNotificationsAsRead } from '../controllers/notificationController.js';

const router = express.Router();

router.use(authenticateUser);

router.get('/', getMyNotifications);
router.patch('/read-all', markAllNotificationsAsRead);
router.patch('/:id/read', markNotificationAsRead);

export default router;
