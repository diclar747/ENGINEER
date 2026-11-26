import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { prisma } from '../database/prisma';
import { config } from '../config';
import { pick, T } from '../config/i18n';
import { whatsappBot } from '../whatsapp/baileys.client';
import { PushService } from './push.service';
import { OtpPurpose } from '@prisma/client';

export interface OtpDispatchResult {
  sent: boolean;
  channel: 'whatsapp' | 'log';
  expiresAt: Date;
  /** Only populated when OTP_DEV_ECHO=true and NODE_ENV=development — never in production. */
  devCode?: string;
}

export class OtpService {
  private static genCode(): string {
    // 6-digit, uniformly distributed, no modulo bias
    return (crypto.randomInt(0, 1_000_000)).toString().padStart(6, '0');
  }

  /**
   * Creates a fresh OTP, invalidates previous unconsumed ones for the same phone+purpose,
   * and delivers it over WhatsApp (Baileys). Falls back to server log if the bot is offline.
   */
  public static async createAndSend(
    phoneNumber: string,
    purpose: OtpPurpose = 'LOGIN'
  ): Promise<OtpDispatchResult> {
    const cleanPhone = phoneNumber.replace(/[^0-9]/g, '');
    const code = this.genCode();
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + config.otp.ttlMinutes * 60_000);

    // Invalidate any still-valid codes so only the newest one works
    await prisma.otpCode.updateMany({
      where: { phoneNumber: cleanPhone, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });

    await prisma.otpCode.create({
      data: { phoneNumber: cleanPhone, codeHash, purpose, expiresAt },
    });

    // Idioma del titular (si ya existe la cuenta); si no, español.
    const owner = await Promise.resolve()
      .then(() => prisma.user.findUnique({ where: { phoneNumber: cleanPhone }, select: { language: true } }))
      .catch(() => null);
    const ol = owner?.language;
    const ttl = config.otp.ttlMinutes;
    const text = `🔐 *Doorway Cortex Bio-Pass*\n\n` + pick(ol, {
      es:
        `Tu código de verificación es:\n\n*${code}*\n\n` +
        `Vence en ${ttl} minutos. No lo compartas con nadie.\n` +
        `_Si no solicitaste este código, ignora este mensaje._`,
      pt:
        `Seu código de verificação é:\n\n*${code}*\n\n` +
        `Expira em ${ttl} minutos. Não compartilhe com ninguém.\n` +
        `_Se você não solicitou este código, ignore esta mensagem._`,
      en:
        `Your verification code is:\n\n*${code}*\n\n` +
        `It expires in ${ttl} minutes. Don't share it with anyone.\n` +
        `_If you didn't request this code, ignore this message._`,
    });

    // Si el titular tiene un `whatsappJid` guardado (típico de cuentas @lid: el
    // número real no es dialable), se manda ahí para que le llegue seguro.
    let target = cleanPhone;
    try {
      const u = await prisma.user.findUnique({ where: { phoneNumber: cleanPhone }, select: { whatsappJid: true, id: true } });
      if (u?.whatsappJid) target = u.whatsappJid;
      // Push, en paralelo al WhatsApp: solo llega si ESTE navegador ya tiene una
      // suscripción guardada para esta cuenta (de una sesión anterior donde aceptó
      // el prompt) — un dispositivo nuevo que nunca se logueó no tiene a quién
      // mandarle nada por push todavía, así que ahí solo llega por WhatsApp.
      if (u?.id) {
        PushService.notify(
          u.id,
          pick(ol, { es: '🔐 Código de verificación Bio-Pass', pt: '🔐 Código de verificação Bio-Pass', en: '🔐 Bio-Pass verification code' }),
          pick(ol, {
            es: `Tu código es ${code}. Vence en ${ttl} minutos. No lo compartas con nadie.`,
            pt: `Seu código é ${code}. Expira em ${ttl} minutos. Não compartilhe com ninguém.`,
            en: `Your code is ${code}. It expires in ${ttl} minutes. Don't share it with anyone.`,
          }),
          { tag: 'biopass-otp' }
        );
      }
    } catch { /* sin acceso a user → se manda al número, sin push */ }
    const delivered = await whatsappBot.sendMessage(target, text);
    const botOnline = whatsappBot.getStatus().connected;

    return {
      sent: delivered,
      channel: botOnline ? 'whatsapp' : 'log',
      expiresAt,
      // Populated whenever OTP_DEV_ECHO is on; the controller only exposes it in development.
      devCode: config.otp.devEcho ? code : undefined,
    };
  }

  /**
   * Verifies a submitted code. Consumes it on success; counts attempts and
   * locks the code after OTP_MAX_ATTEMPTS failures.
   */
  public static async verify(
    phoneNumber: string,
    code: string,
    purpose: OtpPurpose = 'LOGIN'
  ): Promise<{ ok: boolean; reason?: string }> {
    const cleanPhone = phoneNumber.replace(/[^0-9]/g, '');
    const otp = await prisma.otpCode.findFirst({
      where: { phoneNumber: cleanPhone, purpose, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!otp) return { ok: false, reason: T('No hay un código activo. Solicitá uno nuevo.', 'Não há um código ativo. Solicite um novo.', 'There is no active code. Request a new one.') };
    if (otp.expiresAt.getTime() < Date.now()) {
      return { ok: false, reason: T('El código expiró. Solicitá uno nuevo.', 'O código expirou. Solicite um novo.', 'The code has expired. Request a new one.') };
    }
    if (otp.attempts >= config.otp.maxAttempts) {
      await prisma.otpCode.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
      return { ok: false, reason: T('Demasiados intentos. Solicitá un código nuevo.', 'Muitas tentativas. Solicite um código novo.', 'Too many attempts. Request a new code.') };
    }

    const match = await bcrypt.compare(String(code || '').trim(), otp.codeHash);
    if (!match) {
      await prisma.otpCode.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
      return { ok: false, reason: T('Código incorrecto.', 'Código incorreto.', 'Incorrect code.') };
    }

    await prisma.otpCode.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
    return { ok: true };
  }

  /** Housekeeping — drop expired/consumed codes older than a day. */
  public static async purgeStale(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const res = await prisma.otpCode.deleteMany({
      where: { OR: [{ consumedAt: { lt: cutoff } }, { expiresAt: { lt: cutoff } }] },
    });
    return res.count;
  }
}
