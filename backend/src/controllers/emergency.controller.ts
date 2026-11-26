import { Request, Response } from 'express';
import { prisma } from '../database/prisma';
import { withSignedFileUrls } from '../security/signed-url';
import { EmergencyService } from '../services/emergency.service';
import { ZeroKnowledgeSecurity } from '../security/zero-knowledge';
import { T } from '../config/i18n';

/**
 * IP real del visitante. El pedido pasa Cloudflare → Traefik → nginx del frontend
 * (proxy /api) → este backend: 3 saltos, pero `app.set('trust proxy', 1)` solo
 * confía en 1 → `req.ip` terminaba resolviendo la IP INTERNA de Traefik (rango
 * `10.x`), nunca la real — por eso la alerta de escaneo siempre mostraba
 * "Ubicación aproximada: Asunción (Acceso Local/Prueba)" y "IP: 10.0.x.x" incluso
 * en escaneos genuinos desde afuera. Cloudflare (proxied/orange-cloud) siempre
 * pone `CF-Connecting-IP` con la IP real del visitante — se usa esa primero.
 */
function realClientIp(req: Request): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  return req.ip || req.socket.remoteAddress || '127.0.0.1';
}

export class EmergencyController {
  /**
   * Public emergency scan endpoint (No PIN required)
   * Triggers WhatsApp push alert to the owner and logs IP geolocation
   */
  public static async getEmergencyCard(req: Request, res: Response): Promise<void> {
    const { token } = req.params;
    const ip = realClientIp(req);
    const userAgent = req.headers['user-agent'] || 'Unknown Scanner Browser';

    try {
      const data = await EmergencyService.processEmergencyScan(token, ip, userAgent);
      if (!data) {
        res.status(404).json({ error: T('Código de emergencia Bio-Pass no encontrado o inactivo.', 'Código de emergência Bio-Pass não encontrado ou inativo.', 'Bio-Pass emergency code not found or inactive.') });
        return;
      }

      res.json(data);
    } catch (err: any) {
      res.status(500).json({ error: T('Error procesando ficha de emergencia', 'Erro ao processar a ficha de emergência', 'Error processing the emergency card'), details: err.message });
    }
  }

  /**
   * Private consultation mode unlock (Requires 4-digit PIN)
   * Decrypts client-side zero-knowledge encrypted medical studies and history
   */
  public static async unlockConsultationMode(req: Request, res: Response): Promise<void> {
    const { token } = req.params;
    const { pin } = req.body;

    if (!pin || pin.length !== 4) {
      res.status(400).json({ error: T('Se requiere un PIN de 4 dígitos', 'É necessário um PIN de 4 dígitos', 'A 4-digit PIN is required') });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { emergencyToken: token },
      include: {
        medicalStudies: { orderBy: { studyDate: 'desc' } },
        emergencyContacts: true,
      },
    });

    if (!user) {
      res.status(404).json({ error: T('Expediente no encontrado', 'Prontuário não encontrado', 'Record not found') });
      return;
    }

    // Verify PIN against stored Bcrypt hash
    if (user.pinHash) {
      const isPinValid = await ZeroKnowledgeSecurity.verifyPin(pin, user.pinHash);
      if (!isPinValid) {
        res.status(401).json({ error: T('PIN incorrecto. Acceso al historial clínico denegado.', 'PIN incorreto. Acesso ao histórico clínico negado.', 'Wrong PIN. Access to the medical history denied.') });
        return;
      }
    }

    // Log consultation access
    const ip = realClientIp(req);
    await prisma.scanAuditLog.create({
      data: {
        userId: user.id,
        ipAddress: ip,
        userAgent: req.headers['user-agent'] || 'Medical Portal Doctor View',
        mode: 'CONSULTATION_PIN',
        city: 'Acceso Médico Autorizado',
        country: 'PY',
      },
    });

    res.json({
      success: true,
      user: {
        id: user.id,
        fullName: user.fullName,
        ciNumber: user.ciNumber,
        bloodType: user.bloodType,
        emergencyConditions: user.emergencyConditions ? JSON.parse(user.emergencyConditions) : [],
        severeAllergies: user.severeAllergies,
        contraindicatedMeds: user.contraindicatedMeds,
        address: user.address,
        email: user.email,
        encryptionSalt: user.encryptionSalt,
        encryptedMedicalBlob: user.encryptedMedicalBlob,
      },
      // Firmadas y con vencimiento corto: el médico las abre en la consulta, la URL
      // no queda viva después.
      medicalStudies: withSignedFileUrls(user.medicalStudies),
      emergencyContacts: user.emergencyContacts,
    });
  }

  /**
   * 2ª fase del escaneo: el navegador de quien escaneó comparte su GPS.
   * Público (mismo alcance que GET /emergency/:token), sin PIN. Best-effort:
   * si no hay un escaneo reciente al que anclarlo, responde ok igual.
   */
  public static async reportScanLocation(req: Request, res: Response): Promise<void> {
    const { token } = req.params;
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);
    const accuracy = req.body?.accuracy != null ? Number(req.body.accuracy) : undefined;

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      res.status(400).json({ error: T('Coordenadas inválidas', 'Coordenadas inválidas', 'Invalid coordinates') });
      return;
    }

    try {
      const r = await EmergencyService.attachScanLocation(token, lat, lng, accuracy);
      res.json({ ok: r.ok });
    } catch (err: any) {
      console.error('[emergency:location]', err?.message || err);
      res.status(500).json({ error: T('No se pudo registrar la ubicación', 'Não foi possível registrar a localização', 'Could not record the location') });
    }
  }

  /**
   * Triggers emergency call to relative / emergency contact
   */
  public static async callEmergencyContact(req: Request, res: Response): Promise<void> {
    const { token } = req.params;
    const user = await prisma.user.findUnique({
      where: { emergencyToken: token },
      include: { emergencyContacts: { where: { isPrimary: true }, take: 1 } },
    });

    if (!user || !user.emergencyContacts[0]) {
      res.status(404).json({ error: T('Contacto de emergencia no configurado', 'Contato de emergência não configurado', 'Emergency contact not set up') });
      return;
    }

    const contact = user.emergencyContacts[0];
    const callResult = await EmergencyService.triggerEmergencyCall(
      user.id,
      contact.phoneNumber,
      user.fullName || 'Titular Bio-Pass'
    );

    // Sin el número en la respuesta: la ficha es pública (la abre quien escanee el
    // QR) y el teléfono del familiar no tiene por qué aparecer en pantalla.
    res.json({
      success: true,
      message: T(`Llamada de rescate en curso a ${contact.fullName}`, `Chamada de resgate em andamento para ${contact.fullName}`, `Rescue call in progress to ${contact.fullName}`),
      contactName: contact.fullName,
      callSid: callResult.callSid,
    });
  }
}
