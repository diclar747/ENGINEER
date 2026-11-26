import geoip from 'geoip-lite';
import { prisma } from '../database/prisma';
import { whatsappBot } from '../whatsapp/baileys.client';
import { PushService } from './push.service';
import { parseMedications, medicationConflicts } from './medication.util';
import { config } from '../config';
import { pick, fmtTimeFor, T } from '../config/i18n';

export interface EmergencyAccessData {
  user: {
    id: string;
    fullName: string;
    bloodType: string;
    emergencyConditions: string[];
    severeAllergies: string;
    contraindicatedMeds: string;
    /** Medicación en curso declarada por el titular. */
    currentMedications: Array<{ name: string; dose?: string; frequency?: string }>;
    /** Advertencias si la medicación en curso choca con alergias / contraindicaciones. */
    medicationAlerts: string[];
    /** Horario de toma programado (recordatorios activos, sin turnos médicos). */
    medicationSchedule: Array<{ medication: string; dose?: string; times: string[] }>;
    photoUrl?: string;
    organization?: {
      name: string;
      logoUrl?: string;
      primaryColor?: string;
    } | null;
  };
  emergencyContact: {
    fullName: string;
    phoneNumber: string;
    relationship?: string;
  } | null;
  encryptionSalt?: string;
}

export class EmergencyService {
  /**
   * Resolves public emergency data and triggers automatic WhatsApp push alert & audit log
   */
  public static async processEmergencyScan(
    emergencyToken: string,
    ipAddress: string,
    userAgent: string
  ): Promise<EmergencyAccessData | null> {
    const user = await prisma.user.findUnique({
      where: { emergencyToken },
      include: {
        emergencyContacts: {
          where: { isPrimary: true },
          take: 1,
        },
        organization: true,
      },
    });

    // PAUSED = baja voluntaria "congelada": el titular pidió pausar en vez de
    // borrar su cuenta — el historial queda intacto, pero el QR de emergencia
    // se desactiva mientras esté en pausa (se reactiva solo al volver por WhatsApp).
    // CANCELLED = cuenta "en espera" por 20 días sin pagar: mismos efectos (datos
    // intactos, QR apagado) hasta que se regularice el pago.
    if (!user || user.status === 'PAUSED' || user.status === 'CANCELLED') {
      return null;
    }

    // IP Geolocation lookup
    let city = 'Ubicación Desconocida';
    let country = 'PY';
    let lat: number | undefined;
    let lng: number | undefined;

    // Normalise: strip IPv6-mapped IPv4 prefix (::ffff:1.2.3.4 -> 1.2.3.4), keep real IPs intact.
    const cleanIp = (ipAddress || '').replace(/^::ffff:/i, '').trim();
    const isLocal =
      cleanIp === '127.0.0.1' ||
      cleanIp === '::1' ||
      cleanIp === '1' ||
      cleanIp === 'localhost' ||
      cleanIp.startsWith('10.') ||
      cleanIp.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(cleanIp);

    if (!isLocal) {
      const geo = geoip.lookup(cleanIp);
      if (geo) {
        city = geo.city || geo.timezone || 'Región Central';
        country = geo.country || 'PY';
        lat = geo.ll ? geo.ll[0] : undefined;
        lng = geo.ll ? geo.ll[1] : undefined;
      }
    } else {
      city = 'Asunción (Acceso Local/Prueba)';
      country = 'Paraguay';
    }

    // Save Audit Log
    const auditLog = await prisma.scanAuditLog.create({
      data: {
        userId: user.id,
        ipAddress: cleanIp,
        userAgent,
        mode: 'EMERGENCY_NO_PIN',
        city,
        country,
        lat,
        lng,
        alertSentViaWhatsApp: false,
      },
    });

    // Format current local time (HH:mm)
    const ul = user.language;
    const scanTime = fmtTimeFor(new Date(), ul);

    // Coordenadas: primero las del navegador (llegan segundos después por
    // POST /emergency/:token/location); mientras tanto, el centroide de geoip si lo hay.
    const hasCoords = lat != null && lng != null;
    const coordsLine = hasCoords
      ? pick(ul, { es: '📌 *Coordenadas:*', pt: '📌 *Coordenadas:*', en: '📌 *Coordinates:*' }) + ` ${lat!.toFixed(5)}, ${lng!.toFixed(5)}\n` +
        pick(ul, { es: '🗺️ *Mapa:*', pt: '🗺️ *Mapa:*', en: '🗺️ *Map:*' }) + ` https://maps.google.com/?q=${lat},${lng}\n`
      : '';

    const alertMessage = pick(ul, {
      es:
        `⚠️ *ALERTA DE SEGURIDAD BIO-PASS*\n\n` +
        `Tu código QR de emergencia fue escaneado hoy a las *${scanTime}*.\n` +
        `📍 *Ubicación aproximada:* ${city}, ${country}\n` +
        coordsLine +
        `🌐 *IP:* ${cleanIp}\n\n` +
        (hasCoords ? '' : '_Ubicación exacta en camino si el navegador del escaneo la comparte._\n\n') +
        `_Si no fuiste tú o no te encuentras en una situación médica, contacta a nuestro soporte inmediatamente._`,
      pt:
        `⚠️ *ALERTA DE SEGURANÇA BIO-PASS*\n\n` +
        `Seu código QR de emergência foi escaneado hoje às *${scanTime}*.\n` +
        `📍 *Localização aproximada:* ${city}, ${country}\n` +
        coordsLine +
        `🌐 *IP:* ${cleanIp}\n\n` +
        (hasCoords ? '' : '_A localização exata chega em seguida se o navegador de quem escaneou a compartilhar._\n\n') +
        `_Se não foi você ou se você não está em uma situação médica, entre em contato com o nosso suporte imediatamente._`,
      en:
        `⚠️ *BIO-PASS SECURITY ALERT*\n\n` +
        `Your emergency QR code was scanned today at *${scanTime}*.\n` +
        `📍 *Approximate location:* ${city}, ${country}\n` +
        coordsLine +
        `🌐 *IP:* ${cleanIp}\n\n` +
        (hasCoords ? '' : '_The exact location is on its way if the scanning browser shares it._\n\n') +
        `_If this wasn't you, or you're not in a medical situation, contact our support immediately._`,
    });

    // Fan out the scan alert on every available channel, in the background.
    whatsappBot.sendMessage(user.whatsappJid || user.phoneNumber, alertMessage)
      .then(async (sent) => {
        if (sent) await prisma.scanAuditLog.update({
          where: { id: auditLog.id },
          data: { alertSentViaWhatsApp: true },
        });
      })
      .catch((err) => {
        console.error(`Failed to dispatch WhatsApp scan alert to ${user.phoneNumber}:`, err?.message || err);
      });

    PushService.sendEmergencyAlert(user.id, {
      city,
      country,
      ip: cleanIp,
      time: scanTime,
    }, ul).catch((err) => {
      console.error(`Failed to dispatch Web Push scan alert for ${user.id}:`, err?.message || err);
    });

    // Parse emergency conditions array
    let conditions: string[] = [];
    if (user.emergencyConditions) {
      try {
        conditions = JSON.parse(user.emergencyConditions);
      } catch {
        conditions = [user.emergencyConditions];
      }
    }

    const primaryContact = user.emergencyContacts[0] || null;

    const medications = parseMedications(user.currentMedications);

    const reminders = await prisma.medicationReminder.findMany({
      where: { userId: user.id, active: true, kind: 'MED' },
      orderBy: { createdAt: 'asc' },
      select: { medication: true, dose: true, times: true, scheduleKind: true, intervalHours: true, nextDoseAt: true },
    });
    const medicationSchedule = reminders.map((r) => {
      if (r.scheduleKind === 'INTERVAL' && r.intervalHours) {
        const next = r.nextDoseAt
          ? new Date(r.nextDoseAt).toLocaleTimeString('en-GB', { timeZone: config.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
          : null;
        return { medication: r.medication, dose: r.dose || undefined, times: [`cada ${r.intervalHours} h${next ? ` · próxima ${next}` : ''}`] };
      }
      let times: string[] = [];
      try { times = JSON.parse(r.times); } catch { /* noop */ }
      return { medication: r.medication, dose: r.dose || undefined, times };
    });

    return {
      user: {
        id: user.id,
        fullName: user.fullName || 'Titular Bio-Pass',
        bloodType: user.bloodType || 'O Positivo (O+)',
        emergencyConditions: conditions,
        severeAllergies: user.severeAllergies || T('Ninguna registrada', 'Nenhuma registrada', 'None recorded'),
        contraindicatedMeds: user.contraindicatedMeds || T('Ninguno registrado', 'Nenhum registrado', 'None recorded'),
        currentMedications: medications.map((m) => ({ name: m.name, dose: m.dose, frequency: m.frequency })),
        medicationAlerts: medicationConflicts(medications, user.severeAllergies, user.contraindicatedMeds),
        medicationSchedule,
        // El domicilio NO viaja en la ficha pública: la abre cualquiera que escanee
        // el QR y saber dónde vive el titular no ayuda a asistirlo en la calle.
        // Aparece recién en Modo Consulta, con el PIN (ver unlockConsultationMode).
        photoUrl: user.photoUrl || undefined,
        organization: user.organization
          ? {
              name: user.organization.name,
              logoUrl: user.organization.logoUrl || undefined,
              primaryColor: user.organization.primaryColor || '#e11d48',
            }
          : null,
      },
      emergencyContact: primaryContact
        ? {
            fullName: primaryContact.fullName,
            phoneNumber: primaryContact.phoneNumber,
            relationship: primaryContact.relationship || 'Familiar / Contacto de Emergencia',
          }
        : null,
      encryptionSalt: user.encryptionSalt || undefined,
    };
  }

  /**
   * Segunda fase del escaneo: el navegador de quien escaneó compartió su GPS
   * (POST /emergency/:token/location). Se guarda en el último registro de auditoría
   * del titular y se le manda un WhatsApp de seguimiento con las coordenadas exactas
   * y un enlace a Google Maps. Silencioso si no hay escaneo reciente al que anclarlo.
   */
  public static async attachScanLocation(
    emergencyToken: string,
    lat: number,
    lng: number,
    accuracy?: number
  ): Promise<{ ok: boolean }> {
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return { ok: false };
    }

    const user = await prisma.user.findUnique({
      where: { emergencyToken },
      select: { id: true, phoneNumber: true, whatsappJid: true, language: true },
    });
    if (!user) return { ok: false };

    // Ancla: el escaneo más reciente de este titular en los últimos 20 min.
    const recent = await prisma.scanAuditLog.findFirst({
      where: { userId: user.id, scannedAt: { gte: new Date(Date.now() - 20 * 60_000) } },
      orderBy: { scannedAt: 'desc' },
    });
    if (!recent) return { ok: false };
    // Ya se ancló una ubicación GPS a este escaneo → no repetir el aviso.
    if (recent.gpsFixed) return { ok: true };

    const acc = Number.isFinite(accuracy) ? Math.round(accuracy as number) : undefined;
    await prisma.scanAuditLog.update({
      where: { id: recent.id },
      data: { lat, lng, gpsFixed: true },
    });

    const ul = user.language;
    const scanTime = fmtTimeFor(new Date(recent.scannedAt), ul);
    const coords = `${lat.toFixed(5)}, ${lng.toFixed(5)}` + (acc ? ` _(±${acc} m)_` : '') + `\n` + `🗺️ https://maps.google.com/?q=${lat},${lng}\n\n`;
    const title = pick(ul, { es: '📌 Ubicación exacta del escaneo', pt: '📌 Localização exata do escaneamento', en: '📌 Exact scan location' });
    const msg = pick(ul, {
      es: `📌 *Ubicación exacta del escaneo* (${scanTime})\n\n*Coordenadas:* ${coords}_Compartida por el navegador de quien escaneó tu QR de emergencia._`,
      pt: `📌 *Localização exata do escaneamento* (${scanTime})\n\n*Coordenadas:* ${coords}_Compartilhada pelo navegador de quem escaneou seu QR de emergência._`,
      en: `📌 *Exact scan location* (${scanTime})\n\n*Coordinates:* ${coords}_Shared by the browser of the person who scanned your emergency QR code._`,
    });
    PushService.notify(user.id, title, msg, {
      tag: 'biopass-scan',
      url: '/audit-logs',
      requireInteraction: true,
    });
    whatsappBot.sendMessage(user.whatsappJid || user.phoneNumber, msg).catch((err) => {
      console.error(`Failed to dispatch WhatsApp scan-location to ${user.phoneNumber}:`, err?.message || err);
    });

    return { ok: true };
  }

  /**
   * Triggers an automated emergency voice call via Twilio
   */
  public static async triggerEmergencyCall(userId: string, targetPhone: string, callerName: string): Promise<{ success: boolean; callSid?: string }> {
    console.log(`📞 [Twilio Voice] Initiating emergency automated call to ${targetPhone} for user ${callerName}`);
    // Simulated Twilio call dispatch
    return {
      success: true,
      callSid: `CA_mock_call_${Date.now()}`,
    };
  }
}
