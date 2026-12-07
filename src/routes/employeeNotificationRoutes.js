import express from 'express';
import { authenticateUser, requireRoles } from '../middleware/auth.js';
import {
  getVapidPublicKey,
  getMyNotificationPreferences,
  updateMyNotificationPreferences,
  saveMyPushSubscription,
  removeMyPushSubscription,
  getMyPushSubscriptionStatus,
} from '../controllers/employeeNotificationController.js';

const router = express.Router();

// Strictly restricted to EMPLOYEE role only (HR_ADMIN and SUPER_ADMIN receive 403)
router.use(authenticateUser, requireRoles('EMPLOYEE'));

router.get('/vapid-public-key', getVapidPublicKey);
router.get('/preferences', getMyNotificationPreferences);
router.put('/preferences', updateMyNotificationPreferences);
router.post('/subscriptions', saveMyPushSubscription);
router.delete('/subscriptions', removeMyPushSubscription);
router.post('/subscriptions/status', getMyPushSubscriptionStatus);

export default router;
