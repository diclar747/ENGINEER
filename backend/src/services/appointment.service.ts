import { prisma } from '../database/prisma';
import { config } from '../config';
import { whatsappBot } from '../whatsapp/baileys.client';
import { MedicationReminderService } from './medication-reminder.service';
import { DoctorService, DoctorRow } from './doctor.service';
import { PaymentService } from './payment.service';
import { PushService } from './push.service';
import { T, pick, currentLang, fmtDateFor, fmtTimeFor, uiLang } from '../config/i18n';

const TZ = () => config.timezone || 'America/Asuncion';

/** "lunes 20/10 14:30" en hora local PY. */
function fmtWhen(d: Date): string {
  return new Date(d).toLocaleString('es-PY', {
    timeZone: TZ(),
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Cuánto falta, en texto corto. */
function humanIn(ms: number): string {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${Math.max(1, min)} min`;
  const h = Math.round(min / 60);
  if (h < 24) return h === 1 ? '1 hora' : `${h} horas`;
  const d = Math.round(h / 24);
  return d === 1 ? '1 día' : `${d} días`;
}

type ApptWithRel = {
  id: string;
  doctorId: string;
  userId: string | null;
  patientName: string;
  patientPhone: string;
  whenAt: Date;
  durationMinutes: number;
  status: string;
  cost: number | null;
  currency: string;
  patientReminderId: string | null;
  doctor?: DoctorRow;
};

export class AppointmentService {
  /**
   * Crea una reserva con un doctor del catálogo. Si el doctor cobra, la reserva queda
   * en PENDING_PAYMENT y se devuelve el texto de pago (payBlock) para mandarle al
   * paciente; recién al confirmarse el pago (handlePaymentSuccess) se activa y se avisa
   * al doctor. Si no cobra, queda BOOKED y se avisa al doctor al instante.
   */
  static async book(opts: {
    doctorId: string;
    userId?: string | null;
    patientName: string;
    patientPhone: string;
    whenAt: Date;
    source?: string;
  }): Promise<{ appointment: ApptWithRel; needsPayment: boolean; payText?: string } | { error: string }> {
    const doctor = (await prisma.doctor.findUnique({ where: { id: opts.doctorId } })) as DoctorRow | null;
    if (!doctor || !doctor.active) return { error: T('Ese doctor no está disponible.', 'Esse médico não está disponível.', 'That doctor is not available.') };

    // Revalida que el horario siga libre (otro paciente pudo tomarlo).
    const dateKey = new Date(opts.whenAt).toLocaleDateString('en-CA', { timeZone: TZ() });
    const hhmm = new Date(opts.whenAt).toLocaleTimeString('en-GB', { timeZone: TZ(), hour: '2-digit', minute: '2-digit', hour12: false });
    const free = await DoctorService.freeSlots(doctor, dateKey);
    if (!free.includes(hhmm)) return { error: T('Ese horario ya no está disponible. Elegí otro, por favor.', 'Esse horário não está mais disponível. Escolha outro, por favor.', 'That time slot is no longer available. Please pick another one.') };

    const needsPayment = !!doctor.consultationCost && doctor.consultationCost > 0;
    const appt = (await prisma.appointment.create({
      data: {
        doctorId: doctor.id,
        userId: opts.userId || null,
        patientName: opts.patientName.slice(0, 120),
        patientPhone: opts.patientPhone,
        whenAt: opts.whenAt,
        durationMinutes: doctor.slotMinutes || 30,
        status: needsPayment ? 'PENDING_PAYMENT' : 'BOOKED',
        cost: needsPayment ? doctor.consultationCost : null,
        currency: doctor.currency,
        source: opts.source || 'BOT',
      },
    })) as ApptWithRel;
    appt.doctor = doctor;

    if (!needsPayment) {
      await this.confirm(appt.id);
      return { appointment: appt, needsPayment: false };
    }

    // Cobro: genera la orden de pago y arma el bloque de instrucciones.
    const payText = await PaymentService.createAppointmentOrder(appt, doctor).catch((e) => {
      console.error('[APPT] no se pudo crear la orden de pago:', e?.message || e);
      return undefined;
    });
    return { appointment: appt, needsPayment: true, payText };
  }

  /**
   * Confirma una reserva (gratuita o ya pagada): crea el recordatorio espejo que avisa
   * al PACIENTE (reutiliza el motor de medication-reminder) y notifica al doctor.
   * Idempotente: si ya estaba confirmada con recordatorio, no hace nada.
   */
  static async confirm(appointmentId: string): Promise<void> {
    const appt = (await prisma.appointment.findUnique({ where: { id: appointmentId }, include: { doctor: true } })) as any;
    if (!appt || appt.status === 'CANCELLED') return;
    const doctor: DoctorRow = appt.doctor;

    let patientReminderId = appt.patientReminderId as string | null;
    if (!patientReminderId && appt.userId) {
      const specialties = DoctorService.parseSpecialties(doctor.specialties);
      const note = `${specialties[0] ? specialties[0] + ' — ' : ''}${doctor.fullName}`;
      const reminder = await MedicationReminderService.createFromDraft(appt.userId, {
        kind: 'APPOINTMENT',
        medication: note,
        whenAt: new Date(appt.whenAt).toISOString(),
        leadMinutes: 60,
      });
      patientReminderId = reminder.id;
    }

    await prisma.appointment.update({
      where: { id: appt.id },
      data: { status: 'BOOKED', patientReminderId, doctorNotifiedAt: new Date() },
    });
    appt.patientReminderId = patientReminderId;
    await this.notifyDoctor({ ...appt, doctor }, 'NEW');
  }

  /** Cancela una reserva, desactiva el recordatorio del paciente y avisa al doctor. */
  static async cancel(appointmentId: string, opts: { silent?: boolean } = {}): Promise<boolean> {
    const appt = (await prisma.appointment.findUnique({ where: { id: appointmentId }, include: { doctor: true } })) as any;
    if (!appt || appt.status === 'CANCELLED') return false;
    await prisma.appointment.update({ where: { id: appt.id }, data: { status: 'CANCELLED' } });
    // La orden de pago de la consulta deja de estar pendiente: si no, un comprobante
    // mandado después se colgaba de esta reserva ya cancelada (attachProof).
    await prisma.paymentOrder.updateMany({ where: { appointmentId: appt.id, status: 'PENDING' }, data: { status: 'EXPIRED' } }).catch(() => {});
    if (appt.patientReminderId) {
      await prisma.medicationReminder.update({ where: { id: appt.patientReminderId }, data: { active: false } }).catch(() => {});
    }
    if (!opts.silent && appt.doctorNotifiedAt) await this.notifyDoctor(appt, 'CANCELLED');
    return true;
  }

  /**
   * Antes de BORRAR recordatorios: si alguno es el espejo de una reserva con un
   * doctor del catálogo, la reserva se cancela (libera el horario y avisa al
   * doctor). Sin esto, "borrar 1" sobre una cita decía "cancelé la cita" pero la
   * Appointment seguía BOOKED: turno ocupado y el doctor esperando al paciente.
   * Devuelve cuántas reservas canceló.
   */
  static async cancelForReminders(reminderIds: string[]): Promise<number> {
    if (!reminderIds.length) return 0;
    const appts = await prisma.appointment.findMany({
      where: { patientReminderId: { in: reminderIds }, status: { in: ['BOOKED', 'PENDING_PAYMENT'] } },
      select: { id: true },
    });
    let n = 0;
    for (const a of appts) if (await this.cancel(a.id).catch(() => false)) n++;
    return n;
  }

  /** ¿Este recordatorio es el espejo de una reserva vigente con un doctor del catálogo? */
  static async activeForReminder(reminderId: string): Promise<{ id: string } | null> {
    return prisma.appointment.findFirst({
      where: { patientReminderId: reminderId, status: { in: ['BOOKED', 'PENDING_PAYMENT'] } },
      select: { id: true },
    });
  }

  /** Reprograma: cambia la hora de la cita y del recordatorio espejo, y avisa al doctor. */
  static async reschedule(appointmentId: string, whenAt: Date): Promise<boolean> {
    const appt = (await prisma.appointment.findUnique({ where: { id: appointmentId }, include: { doctor: true } })) as any;
    if (!appt || appt.status === 'CANCELLED') return false;
    await prisma.appointment.update({ where: { id: appt.id }, data: { whenAt, doctorLastSlot: null } });
    if (appt.patientReminderId) {
      await prisma.medicationReminder
        .update({ where: { id: appt.patientReminderId }, data: { whenAt, active: true, lastSentSlot: null } })
        .catch(() => {});
    }
    appt.whenAt = whenAt;
    if (appt.doctorNotifiedAt && appt.status === 'BOOKED') await this.notifyDoctor(appt, 'RESCHEDULED');
    return true;
  }

  /** Manda un aviso al WhatsApp del doctor (el doctor no interactúa con el bot). */
  static async notifyDoctor(appt: ApptWithRel, kind: 'NEW' | 'REMINDER' | 'CANCELLED' | 'RESCHEDULED'): Promise<boolean> {
    const doctor = appt.doctor;
    if (!doctor?.whatsappNumber) return false;
    const when = fmtWhen(appt.whenAt);
    const paciente = `${appt.patientName}${appt.patientPhone ? ` (${appt.patientPhone})` : ''}`;
    let text = '';
    switch (kind) {
      case 'NEW':
        text =
          `📅 *Nueva reserva de consulta*\n\n` +
          `👤 *Paciente:* ${paciente}\n` +
          `🕒 *Cuándo:* ${when}\n` +
          (appt.cost ? `💵 *Consulta:* ${DoctorService.formatMoney(appt.cost, appt.currency)} (pagada)\n` : '') +
          `\n_Aviso automático de Bio-Pass. Si no podés atender, coordiná con el paciente._`;
        break;
      case 'REMINDER':
        text =
          `🔔 *Recordatorio de cita*\n\n` +
          `👤 *Paciente:* ${paciente}\n` +
          `🕒 ${when}\n` +
          `⏱️ Faltan ${humanIn(new Date(appt.whenAt).getTime() - Date.now())}.`;
        break;
      case 'CANCELLED':
        text = `❌ *Cita cancelada*\n\n👤 *Paciente:* ${paciente}\n🕒 Era: ${when}`;
        break;
      case 'RESCHEDULED':
        text = `🔄 *Cita reprogramada*\n\n👤 *Paciente:* ${paciente}\n🕒 *Nueva fecha:* ${when}`;
        break;
    }
    return whatsappBot.sendMessage(doctor.whatsappNumber, text);
  }

  /** Citas con doctor del catálogo que todavía no pasaron, para el paciente (bot/web). */
  static async upcomingForUser(userId: string): Promise<ApptWithRel[]> {
    return (await prisma.appointment.findMany({
      where: { userId, status: { in: ['BOOKED', 'PENDING_PAYMENT'] }, whenAt: { gt: new Date() } },
      orderBy: { whenAt: 'asc' },
      include: { doctor: true },
    })) as any;
  }

  /**
   * Cron (cada minuto): le recuerda a cada DOCTOR su próxima cita, `doctorLeadMinutes`
   * antes. Los avisos al PACIENTE los sigue mandando el tick() de medication-reminder a
   * través del recordatorio espejo, así que acá solo se avisa al doctor. Devuelve cuántos
   * avisos salieron.
   */
  static async tickDoctorReminders(): Promise<number> {
    if (!whatsappBot.getStatus().connected) return 0;
    const now = Date.now();
    const appts = (await prisma.appointment.findMany({
      where: { status: 'BOOKED', whenAt: { gt: new Date(now - 15 * 60_000) } },
      include: { doctor: true },
    })) as any[];
    let sent = 0;
    for (const appt of appts) {
      const doctor: DoctorRow = appt.doctor;
      if (!doctor?.whatsappNumber) continue;
      const lead = Math.max(1, doctor.doctorLeadMinutes || 120);
      const until = new Date(appt.whenAt).getTime() - now;
      const due = until - lead * 60_000 <= 30_000 && until > -15 * 60_000;
      if (!due || appt.doctorLastSlot === 'LEAD') continue;
      if (await this.notifyDoctor(appt, 'REMINDER')) {
        await prisma.appointment.update({ where: { id: appt.id }, data: { doctorLastSlot: 'LEAD' } });
        sent++;
      }
    }
    if (sent) console.log(`⏰ [CRON] ${sent} recordatorio(s) a doctores enviado(s).`);
    return sent;
  }

  /**
   * Hasta cuándo se guarda el horario de una reserva impaga: 24 h desde que se
   * reservó, pero nunca más allá de 2 h antes de la consulta; como mínimo 30 min
   * para pagar (y nunca después de la consulta misma).
   */
  static payDeadline(createdAt: Date, whenAt: Date): Date {
    const c = new Date(createdAt).getTime();
    const w = new Date(whenAt).getTime();
    let d = Math.min(c + 24 * 3600_000, w - 2 * 3600_000);
    d = Math.max(d, c + 30 * 60_000);
    d = Math.min(d, w);
    return new Date(d);
  }

  /** "08/12/2026 18:30" en el idioma dado (o el del mensaje en curso). */
  static deadlineLabel(d: Date, lang: string = currentLang()): string {
    return `${fmtDateFor(d, lang)} ${fmtTimeFor(d, lang)}`;
  }

  /**
   * Cron: libera las reservas con doctor que siguen impagas pasado el plazo
   * (payDeadline). Antes quedaban PENDING_PAYMENT para siempre y ese horario no
   * se podía volver a reservar. Si el paciente ya mandó comprobante se respeta
   * hasta la hora de la consulta (lo está revisando un admin). Avisa al paciente.
   */
  static async expireUnpaid(): Promise<number> {
    const now = Date.now();
    const appts = (await prisma.appointment.findMany({
      where: { status: 'PENDING_PAYMENT' },
      include: { doctor: true, paymentOrders: true, user: true },
    })) as any[];
    let n = 0;
    for (const a of appts) {
      const hasProof = (a.paymentOrders || []).some((o: any) => !!o.proofFile);
      const deadline = hasProof ? new Date(a.whenAt) : this.payDeadline(a.createdAt, a.whenAt);
      if (now < deadline.getTime()) continue;
      if (!(await this.cancel(a.id, { silent: true }).catch(() => false))) continue;
      n++;
      const u = a.user;
      const target = u?.whatsappJid || u?.phoneNumber || a.patientPhone;
      if (!target || new Date(a.whenAt).getTime() < now) continue;
      const lang = uiLang(u?.language);
      const when = `${fmtDateFor(new Date(a.whenAt), lang)} ${fmtTimeFor(new Date(a.whenAt), lang)}`;
      const dr = a.doctor?.fullName || '';
      const text = pick(lang, {
        es: `⌛ *Reserva liberada*\n\nTu reserva con *${dr}* para el ${when} se liberó porque no recibimos el pago a tiempo.\n\nSi todavía querés la consulta, reservá de nuevo desde el *MENU* (opción de doctores). Si ya pagaste, mandá el comprobante acá y lo revisamos.`,
        pt: `⌛ *Reserva liberada*\n\nSua reserva com *${dr}* para ${when} foi liberada porque não recebemos o pagamento a tempo.\n\nSe ainda quiser a consulta, reserve de novo pelo *MENU* (opção de médicos). Se já pagou, envie o comprovante aqui e nós verificamos.`,
        en: `⌛ *Booking released*\n\nYour booking with *${dr}* for ${when} was released because we didn't receive the payment in time.\n\nIf you still want the appointment, book again from the *MENU* (doctors option). If you already paid, send the receipt here and we'll check it.`,
      });
      await whatsappBot.sendMessage(target, text).catch(() => false);
    }
    if (n) console.log(`⌛ [CRON] ${n} reserva(s) impaga(s) liberada(s).`);
    return n;
  }

  /** Confirma el pago de una consulta: llamado desde handlePaymentSuccess. */
  static async onPaymentConfirmed(appointmentId: string): Promise<void> {
    const pre = (await prisma.appointment.findUnique({ where: { id: appointmentId }, include: { doctor: true, user: true } })) as any;
    if (pre?.status === 'CANCELLED') {
      // El pago llegó DESPUÉS de que la reserva se liberó (o se canceló). Si el
      // horario sigue libre y falta para la consulta, se reactiva; si no, se avisa
      // al paciente y a cobranzas para reprogramar o devolver la plata.
      const lang = uiLang(pre.user?.language);
      const target = pre.user?.whatsappJid || pre.user?.phoneNumber || pre.patientPhone;
      const dateKey = new Date(pre.whenAt).toLocaleDateString('en-CA', { timeZone: TZ() });
      const hhmm = new Date(pre.whenAt).toLocaleTimeString('en-GB', { timeZone: TZ(), hour: '2-digit', minute: '2-digit', hour12: false });
      const stillFree =
        !!pre.doctor?.active &&
        new Date(pre.whenAt).getTime() > Date.now() + 15 * 60_000 &&
        (await DoctorService.freeSlots(pre.doctor, dateKey).catch(() => [] as string[])).includes(hhmm);
      if (stillFree) {
        await prisma.appointment.update({ where: { id: pre.id }, data: { status: 'PENDING_PAYMENT' } });
        // sigue abajo: confirm() la pasa a BOOKED y avisa al doctor
      } else {
        const when = `${fmtDateFor(new Date(pre.whenAt), lang)} ${fmtTimeFor(new Date(pre.whenAt), lang)}`;
        const dr = pre.doctor?.fullName || '';
        if (target) {
          await whatsappBot
            .sendMessage(
              target,
              pick(lang, {
                es: `✅ Recibimos tu pago de la consulta con *${dr}* (${when}), pero ese horario ya no está disponible.\n\nTe vamos a escribir para reprogramarla o devolverte el dinero. Si querés, escribí *SOPORTE*.`,
                pt: `✅ Recebemos seu pagamento da consulta com *${dr}* (${when}), mas esse horário não está mais disponível.\n\nVamos te escrever para remarcar ou devolver o dinheiro. Se quiser, escreva *SUPORTE*.`,
                en: `✅ We received your payment for the appointment with *${dr}* (${when}), but that time slot is no longer available.\n\nWe'll contact you to reschedule or refund it. You can also type *SUPPORT*.`,
              })
            )
            .catch(() => false);
        }
        const { adminWhatsapp } = await PaymentService.getPaymentMethods().catch(() => ({ adminWhatsapp: [] as string[] }));
        const note =
          `⚠️ *Pago de consulta sobre reserva ya liberada*\n\n` +
          `👤 ${pre.patientName} (${pre.patientPhone})\n🩺 ${dr}\n🕒 Era: ${fmtWhen(pre.whenAt)}\n` +
          `💵 ${pre.cost ? DoctorService.formatMoney(pre.cost, pre.currency) : ''}\n\n` +
          `El horario ya no está libre: coordiná con el paciente para reprogramar o devolver el pago.`;
        for (const admin of adminWhatsapp || []) await whatsappBot.sendMessage(admin, note).catch(() => false);
        return;
      }
    }
    await this.confirm(appointmentId);
    const appt = (await prisma.appointment.findUnique({ where: { id: appointmentId } })) as any;
    if (appt?.userId) {
      PushService.notify(appt.userId, '✅ Turno confirmado', `Tu consulta quedó reservada para el ${fmtWhen(appt.whenAt)}.`, {
        tag: `appt-${appt.id}`,
        url: '/dashboard',
      });
    }
  }
}
