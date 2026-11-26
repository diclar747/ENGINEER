import { Request, Response } from 'express';
import { AuthenticatedRequest } from '../security/jwt';
import { PushService } from '../services/push.service';
import { prisma } from '../database/prisma';
import { T } from '../config/i18n';

export class PushController {
  /** Public — the browser needs this to build a subscription. */
  static getVapidPublicKey(_req: Request, res: Response): void {
    res.json({ enabled: PushService.enabled, publicKey: PushService.publicKey || null });
  }

  /**
   * Register a browser push subscription. Works anonymously (emergency-card viewers),
   * bound to the logged-in user when an Authorization header is present, or bound via
   * `emergencyToken` — the link the bot sends by WhatsApp (`/push/:emergencyToken`) for
   * members who only ever registered by chat and never logged into the web with their PIN.
   */
  static async subscribe(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!PushService.enabled) {
      res.status(503).json({ error: T('Web Push no está configurado en el servidor (faltan claves VAPID).', 'O Web Push não está configurado no servidor (faltam as chaves VAPID).', 'Web Push is not configured on the server (VAPID keys missing).') });
      return;
    }
    const { subscription, emergencyToken } = req.body;
    let userId = req.user?.userId;
    if (!userId && emergencyToken) {
      const u = await prisma.user.findUnique({ where: { emergencyToken: String(emergencyToken) }, select: { id: true } });
      userId = u?.id;
    }
    try {
      await PushService.saveSubscription(
        subscription,
        userId,
        req.headers['user-agent'] as string | undefined
      );
      res.json({ success: true, bound: !!userId });
    } catch (err: any) {
      res.status(400).json({ error: err.message || T('No se pudo registrar la suscripción', 'Não foi possível registrar a inscrição', 'Could not register the subscription') });
    }
  }

  static async unsubscribe(req: Request, res: Response): Promise<void> {
    const { endpoint } = req.body;
    if (!endpoint) {
      res.status(400).json({ error: T('endpoint requerido', 'endpoint obrigatório', 'endpoint is required') });
      return;
    }
    await PushService.removeSubscription(endpoint);
    res.json({ success: true });
  }

  /** Fire a test notification to the current user's devices. */
  static async test(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user) {
      res.status(401).json({ error: T('No autorizado', 'Não autorizado', 'Unauthorized') });
      return;
    }
    const result = await PushService.sendToUser(req.user.userId, {
      title: T('🔔 Bio-Pass — notificaciones activas', '🔔 Bio-Pass — notificações ativadas', '🔔 Bio-Pass — notifications enabled'),
      body: T('Recibirás una alerta aquí cada vez que alguien escanee tu QR de emergencia.', 'Você receberá um alerta aqui sempre que alguém escanear seu QR de emergência.', 'You will get an alert here every time someone scans your emergency QR.'),
      tag: 'biopass-test',
      url: '/dashboard',
    });
    res.json({ success: true, ...result });
  }
}
