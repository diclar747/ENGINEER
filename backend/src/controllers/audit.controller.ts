import { Response } from 'express';
import { prisma } from '../database/prisma';
import { AuthenticatedRequest } from '../security/jwt';
import { T } from '../config/i18n';

export class AuditController {
  static async listMine(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user) {
      res.status(401).json({ error: T('No autorizado', 'Não autorizado', 'Unauthorized') });
      return;
    }

    try {
      const logs = await prisma.scanAuditLog.findMany({
        where: { userId: req.user.userId },
        orderBy: { scannedAt: 'desc' },
        take: 200,
        select: {
          id: true,
          scannedAt: true,
          ipAddress: true,
          userAgent: true,
          mode: true,
          city: true,
          country: true,
          gpsFixed: true,
          alertSentViaWhatsApp: true,
        },
      });
      res.json({ logs });
    } catch (error) {
      console.error('[audit] No se pudo cargar el historial', error);
      res.status(500).json({ error: T('No se pudo cargar el historial de accesos.', 'Não foi possível carregar o histórico de acessos.', 'Could not load the access history.') });
    }
  }
}
