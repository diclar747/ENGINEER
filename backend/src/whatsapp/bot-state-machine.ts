import path from 'path';
import { prisma } from '../database/prisma';
import { ZeroKnowledgeSecurity } from '../security/zero-knowledge';
import { OcrAiService } from '../services/ocr-ai.service';
import { PaymentService, fmtGs, fmtUsd, fmtBrl } from '../services/payment.service';
import { ReferralService } from '../services/referral.service';
import { AccountPurgeService } from '../services/account-purge.service';
import { BancardService } from '../services/bancard.service';
import { QrPdfService } from '../services/qr-pdf.service';
import { StorageService } from '../storage/storage.service';
import { NiroService } from '../services/niro.service';
import {
  Medication,
  parseMedications,
  mergeMedications,
  removeMedication,
  formatMedications,
  medicationConflicts,
} from '../services/medication.util';
import { AiPromptService, PromptScope } from '../services/ai-prompt.service';
import { MedicationReminderService, ReminderDraft, parseTreatmentEnd, toNum } from '../services/medication-reminder.service';
import { DoctorService } from '../services/doctor.service';
import { AppointmentService } from '../services/appointment.service';
import { EmailService } from '../services/email.service';
import {
  ALL_DATES,
  DateRange,
  addDaysYmd,
  formatYmd,
  inRange,
  parseDateRange,
  todayYmd,
  ymdOf,
  ymdToDate,
} from '../services/date-range.util';
import {
  PACK_THRESHOLD,
  ZIP_PART_MAX_BYTES,
  buildReportPdf,
  buildZipParts,
  safeFileName,
} from '../services/download-pack.service';
import { NlpHandler } from './nlp-handler';
import { IntentRouter, nowInParaguay, refineInterpretation, nameMatches } from './intent-router';
import { whatsappBot } from './baileys.client';
import { config } from '../config';
import { termsUrl as termsUrlFor } from '../legal/terms';
import { T, runWithLang, setCurrentLang, currentLang, localeFor, fmtDateFor } from '../config/i18n';
import bcrypt from 'bcryptjs';

export interface InboundMessage {
  from: string; // Phone number e.g. "595981123456"
  body?: string;
  mediaBuffer?: Buffer;
  mediaMimeType?: string;
  mediaFilename?: string;
  /** true si el chat llega por "@lid" (WhatsApp no expone el número real) — ver ACTIVE_LINK_PHONE. */
  isLid?: boolean;
  /** true si el mensaje ERA una nota de voz pero Niro no devolvió texto (audio
   *  ilegible, cortado, o el servicio falló) — sin esto, un `body` vacío se lee
   *  igual que un silencio real y el bot responde como si fuera un saludo. */
  audioTranscriptionFailed?: boolean;
  /** Re-despacho interno del intérprete de intención (ya interpretado → no volver a llamar a la IA). */
  routed?: boolean;
  /** Por dónde llegó: 'whatsapp' (el chat ES del dueño del número) o 'web' (asistente
   *  público /registro, que NO verifica la titularidad del número → sin documentos). */
  channel?: 'whatsapp' | 'web';
}

export interface BotResponse {
  replyText: string;
  mediaAttachment?: {
    buffer: Buffer;
    mimetype: string;
    filename: string;
    caption?: string;
    /** 'image' sends as an inline photo (e.g. payment QR); default 'document'. */
    kind?: 'image' | 'document';
  };
  /** Cuando es true el adjunto se manda ANTES del texto (p. ej. el QR de pago, para que
   *  "escaneá el QR de arriba" sea literal en el chat). Default: texto y después adjunto. */
  mediaFirst?: boolean;
  /** Más adjuntos, enviados en orden DESPUÉS del texto y del adjunto principal (ej. todos los estudios). */
  extraAttachments?: Array<NonNullable<BotResponse['mediaAttachment']>>;
}


/** Decodes a `data:<mime>;base64,<...>` string (as produced by QRCode.toDataURL)
 *  into a BotResponse mediaAttachment ready to send as an inline image. */
function qrAttachment(dataUrl: string | undefined | null, caption: string): BotResponse['mediaAttachment'] | undefined {
  if (!dataUrl) return undefined;
  const m = dataUrl.match(/^data:([\w/+.-]+);base64,(.+)$/);
  if (!m) return undefined;
  return { buffer: Buffer.from(m[2], 'base64'), mimetype: m[1], filename: 'pago-qr.png', caption, kind: 'image' };
}

/**
 * Consulta libre a la IA. El system prompt sale de /admin → IA (AiPromptService),
 * según el momento del usuario: PRE_REGISTRO (aún no registrado) o MIEMBRO_ACTIVO.
 */
async function askNiro(
  userText: string,
  opts: { name?: string; scope?: PromptScope; lang?: 'es' | 'gn' | 'pt' | 'en' } = {}
): Promise<string | null> {
  if (!NiroService.enabled || !userText || userText.trim().length < 4) return null;
  const system = await AiPromptService.getSystemPrompt(opts.scope || 'GENERAL');
  const langName = opts.lang === 'gn' ? 'guaraní' : opts.lang === 'pt' ? 'portugués (do Brasil)' : opts.lang === 'en' ? 'inglés' : 'español rioplatense';
  const tone =
    ` ESTILO OBLIGATORIO: respondé SIEMPRE en ${langName} (el idioma de la persona), con un tono *cálido, cercano y humano*, en frases cortas y claras. ` +
    'NADA de tecnicismos ni jerga (no digas "Zero-Knowledge", "OCR", "encriptación", "4-digit PIN", etc.): hablá del *beneficio* para la persona, simple. ' +
    'Usá algunos emojis con moderación para que se vea amable y ordenado. No más de 6-7 líneas.';
  // Nota de capacidades — los prompts guardados en /admin pueden estar desactualizados
  // (hacían que la IA respondiera "Bio-Pass no gestiona citas médicas").
  const caps =
    opts.scope === 'MIEMBRO_ACTIVO'
      ? ' DATO IMPORTANTE (no lo contradigas): Bio-Pass SÍ permite, por WhatsApp. Opción 5 del menú: *recordatorios de toma de medicación* ("cada X horas" o a horas fijas). ' +
        'Opción 6 (o escribiendo *DOCTOR*): *RESERVAR UNA CITA con un doctor del catálogo* — la persona elige la especialidad, ve los *horarios libres* reales y saca el turno; el doctor queda avisado por WhatsApp y le llega recordatorio a ambos. Si no hay doctores del catálogo para esa especialidad, igual puede cargar un *recordatorio de turno* propio. ' +
        'Si preguntan "¿qué especialidades/doctores hay?", "¿tienen cardiólogo?", "quiero reservar/sacar un turno", decile que escriba *DOCTOR* o la especialidad y lo guías. ' +
        `Correo de soporte de Bio-Pass (el único válido, no inventes otro): ${config.supportEmail}. ` +
        'Por este chat NO atiende ninguna persona ni agente humano: nunca digas que lo conectás con soporte o que alguien le va a responder acá; indicale que escriba a ese correo. ' +
        'El titular puede preguntar "¿qué cita tengo?", "¿cuál es mi próxima toma?", "¿qué estoy tomando?" y el sistema le responde con sus datos reales. ' +
        'NUNCA digas que Bio-Pass no maneja citas, turnos o recordatorios. Si pregunta por sus citas, decile que escriba "¿tengo alguna cita pendiente?".'
      : ' DATO IMPORTANTE (no lo contradigas): además de la ficha médica de emergencia por QR y de guardar medicamentos/recetas/estudios, ' +
        'Bio-Pass —una vez que la persona se registra— permite programar por WhatsApp *recordatorios de toma de medicación* y *recordatorios de turnos / citas médicas* ' +
        '(no reserva la cita con el consultorio, solo avisa antes). Si preguntan por esto, confirmá que sí y sugerí registrarse (menos de 3 minutos). ' +
        `Correo de soporte de Bio-Pass (el único válido, no inventes otro): ${config.supportEmail}. ` +
        'Por este chat NO atiende ninguna persona: para hablar con soporte, que escriba a ese correo.';
  const out = await NiroService.chat([
    { role: 'system', content: system + caps + tone + (opts.name ? ` El usuario se llama ${opts.name}.` : '') },
    { role: 'user', content: userText.trim() },
  ]);
  // WhatsApp usa *negrita* (un asterisco); el "**texto**" de markdown se ve con asteriscos sueltos.
  return out ? out.replace(/\*\*(.+?)\*\*/g, '*$1*').replace(/^#{1,6}\s+/gm, '') : out;
}

/** Presentación cálida de Bio-Pass (cuando alguien pide "más información"): enfocada en
 *  el beneficio, en español, sin tecnicismos. Cierra invitando a elegir idioma para empezar. */
const BIOPASS_PRESENTACION =
  `👋 *¡Hola! Qué bueno que escribís* 💙\n\n` +
  `*Bio-Pass* es tu *pasaporte médico* que te acompaña siempre en el celular. 📱\n\n` +
  `✨ *¿Qué hace por vos?*\n` +
  `🚨 En una emergencia, quien te auxilie escanea tu *QR* y ve al instante tu info vital (grupo sanguíneo, alergias, contacto de emergencia). _Puede salvarte la vida._\n` +
  `🩺 Reservás *citas con nuestros doctores* desde acá, con sus horarios disponibles.\n` +
  `💊 Te *recordamos* tus medicamentos y turnos para que no te olvides.\n` +
  `📂 Guardás tus *estudios y recetas* siempre a mano y protegidos.\n\n` +
  `🔒 Tu información privada es *solo tuya*: la abrís con tu PIN, nadie más.\n\n` +
  `⏱️ *Crear tu Bio-Pass toma menos de 3 minutos*, todo por este chat.\n\n` +
  `_¿Empezamos? Elegí tu idioma:_\n` +
  `*[1]* Español 🇪🇸  ·  *[2]* Guaraní 🇵🇾  ·  *[3]* Português 🇧🇷  ·  *[4]* English 🇬🇧`;

/** Pedido de "más información / ¿qué es? / ¿cómo funciona?" (texto ya normalizado sin tildes). */
function wantsBioPassInfo(c: string): boolean {
  return /\b(informacion|info|saber mas|mas info|conocer|de que (se trata|va)|que es (bio|biopass|bio-?pass)|como funciona|me interesa|contame|contanos|cuentame|quiero saber|explicame|mas informacion)\b/.test(c);
}

/**
 * Detecta un pedido de VER el catálogo: "¿qué especialidades hay?" (→ 'specialties')
 * o "¿qué doctores/médicos tienen?" / "pasame los doctores" (→ 'doctors'). null si no aplica.
 * `c` ya viene normalizado (minúsculas, sin tildes). No matchea un pedido de RESERVAR puntual.
 */
function catalogListMode(c: string): 'specialties' | 'doctors' | null {
  const verb = /\b(que|cuale?s?|hay|tienen|ten[eé]s|lista|listar|mostr\w*|ver|pasame|pasar|dame|dispon\w*|conoce\w*|hay\s+alguno?s?)\b/;
  const askSpec = /\bespecialidad\w*\b/.test(c) && (verb.test(c) || /\bespecialidad\w*\s*\??$/.test(c));
  const booking = /\b(reservar|turno con|cita con|quiero un|necesito un|con el|con la|agendar)\b/.test(c);
  const askDocs = /\b(doctor\w*|medico\w*|profesional\w*)\b/.test(c) && verb.test(c) && !booking;
  if (askSpec) return 'specialties';
  if (askDocs) return 'doctors';
  return null;
}

/** "¿Cómo funciona la reserva?" / "¿cómo saco un turno?" (pregunta informativa, NO iniciar el flujo). */
function wantsHowToReserve(c: string): boolean {
  return (
    /\bcomo\b/.test(c) &&
    /\b(funciona|reserv\w*|agend\w*|sacar|saco|hago|puedo|hace|se saca|se reserva)\b/.test(c) &&
    /\b(reserv\w*|turno|cita|doctor\w*|medico\w*|especialidad\w*)\b/.test(c) &&
    !/\b(mis?|tengo|cuando|cuale?s?|ya tengo)\b/.test(c)
  );
}

const comoReservarText = (): string => T(
  `🩺 *Reservar un turno con un doctor es muy fácil:*\n\n` +
  `1️⃣ Decime la *especialidad* (ej: _"necesito un cardiólogo"_) o escribí *DOCTOR* para ver la lista.\n` +
  `2️⃣ Elegís el *doctor* y el *día*.\n` +
  `3️⃣ Te muestro los *horarios libres* y elegís la hora.\n` +
  `4️⃣ *Confirmás* ✅. Si el doctor cobra, te paso el *link de pago* (tarjeta o QR por Bancard).\n\n` +
  `🔔 Después te recuerdo antes de la cita, y el doctor también queda avisado.\n\n` +
  `_¿Querés reservar ahora? Escribí *DOCTOR* o la especialidad que buscás._`,
  `🩺 *Marcar uma consulta com um médico é muito fácil:*\n\n` +
  `1️⃣ Me diga a *especialidade* (ex: _"preciso de um cardiologista"_) ou escreva *DOCTOR* para ver a lista.\n` +
  `2️⃣ Você escolhe o *médico* e o *dia*.\n` +
  `3️⃣ Eu mostro os *horários livres* e você escolhe a hora.\n` +
  `4️⃣ Você *confirma* ✅. Se o médico cobrar, eu envio o *link de pagamento* (cartão ou QR pela Bancard).\n\n` +
  `🔔 Depois eu te lembro antes da consulta, e o médico também fica avisado.\n\n` +
  `_Quer marcar agora? Escreva *DOCTOR* ou a especialidade que procura._`,
  `🩺 *Booking an appointment with a doctor is easy:*\n\n` +
  `1️⃣ Tell me the *specialty* (e.g. _"I need a cardiologist"_) or type *DOCTOR* to see the list.\n` +
  `2️⃣ Choose the *doctor* and the *day*.\n` +
  `3️⃣ I'll show you the *available times* and you pick one.\n` +
  `4️⃣ *Confirm* ✅. If the doctor charges a fee, I'll send you the *payment link* (card or QR via Bancard).\n\n` +
  `🔔 Then I'll remind you before the appointment, and the doctor is notified too.\n\n` +
  `_Want to book now? Type *DOCTOR* or the specialty you're looking for._`
);

/** Texto del catálogo de doctores: lista de especialidades, o lista de doctores. null si no hay. */
async function doctorCatalogText(mode: 'specialties' | 'doctors'): Promise<string | null> {
  const docs = await DoctorService.findBySpecialty(null);
  if (!docs.length) return null;
  const specs = Array.from(new Set(docs.flatMap((d) => DoctorService.parseSpecialties(d.specialties)))).sort((a, b) => a.localeCompare(b, 'es'));
  if (mode === 'specialties') {
    return T((
      `🩺 *Especialidades disponibles (${specs.length}):*\n\n` +
      specs.map((s) => `• ${s}`).join('\n') +
      `\n\n_Para reservar, decime la especialidad — ej: *"necesito un cardiólogo"* — o escribí *DOCTOR*._`
    ), (
      `🩺 *Especialidades disponíveis (${specs.length}):*\n\n` +
      specs.map((s) => `• ${s}`).join('\n') +
      `\n\n_Para agendar, me diga a especialidade — ex: *"preciso de um cardiologista"* — ou escreva *DOCTOR*._`
    ), (
      `🩺 *Available specialties (${specs.length}):*\n\n` +
      specs.map((s) => `• ${s}`).join('\n') +
      `\n\n_To book, tell me the specialty — e.g. *"I need a cardiologist"* — or type *DOCTOR*._`
    ));
  }
  const list = docs
    .slice(0, 25)
    .map((d, i) => `*${i + 1}.* 🩺 *${d.fullName}* — ${DoctorService.parseSpecialties(d.specialties).join(', ') || '—'} · ${DoctorService.formatMoney(d.consultationCost, d.currency)}`)
    .join('\n');
  return T((
    `🩺 *Nuestros doctores (${docs.length}):*\n\n` +
    list +
    `\n\n_Para reservar con alguno, escribí *DOCTOR* o la especialidad (ej: "quiero un cardiólogo")._`
  ), (
    `🩺 *Nossos médicos (${docs.length}):*\n\n` +
    list +
    `\n\n_Para agendar com algum deles, escreva *DOCTOR* ou a especialidade (ex: "quero um cardiologista")._`
  ), (
    `🩺 *Our doctors (${docs.length}):*\n\n` +
    list +
    `\n\n_To book with one of them, type *DOCTOR* or the specialty (e.g. "I want a cardiologist")._`
  ));
}

/** Traduce por código de idioma explícito (ES/GN/PT/EN). PT/EN caen a ES si faltan. */
function trLang(l: string, m: { es: string; gn: string; pt?: string; en?: string }): string {
  switch ((l || 'ES').toUpperCase()) {
    case 'GN': return m.gn;
    case 'PT': return m.pt ?? m.es;
    case 'EN': return m.en ?? m.es;
    default: return m.es;
  }
}

/** minúsculas, sin acentos y sin signos al principio/fin — para comparar respuestas cortas. */
function norm(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}]+$/u, '')
    .trim();
}

/** ¿La respuesta a una confirmación *[1]* Sí / *[2]* No es un "sí"?
 *  Tolera "1", "1 …", "si", "sí", "sip", "dale", "ok", "listo", "correcto",
 *  "confirmo", "continuar", "de acuerdo", un 👍 / ✅, y el texto del botón
 *  copiado ("[1] Sí, continuar ✅"). Antes solo `=== '1'` / includes('si') → un
 *  "Sí" con tilde o un "dale" caían al else y reiniciaban el paso (loop). */
function isAffirmative(text: string): boolean {
  const raw = (text || '').trim();
  if (/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+$/u.test(raw) && /[\u{1F44D}\u{1F44C}✅\u{1F64C}]/u.test(raw)) {
    return true; // 👍 👌 ✅ 🙌 a secas
  }
  // Una pregunta ("¿tengo turno?", "¿me decís si...?") nunca es una respuesta
  // afirmativa a una confirmación — antes se colaba por palabras sueltas
  // ("si", "vale", "bien") que también aparecen dentro de preguntas reales.
  if (/[?¿]/.test(raw)) return false;
  const t = norm(raw);
  if (!t) return false;
  if (/^2\b/.test(t) || /\bno\b/.test(t)) return false;
  return (
    /^1\b/.test(t) ||
    // "si"/"sisi"/etc. SOLO cuentan como el "sí" afirmativo si abren la frase — en
    // "necesito saber si tengo..." es la conjunción condicional, no una respuesta.
    // Sin anclar al inicio, ese "si" del medio se leía como "sí, dale" y el bot
    // contestaba "seguimos" en vez de la pregunta real que se le hizo.
    /^(si|sisi|sip|sipi|sipe)\b/.test(t) ||
    /\b(dale|ok|oka|okey|okay|listo|correcto|correctos|correcta|correctas|confirmo|confirmar|confirmado|confirmados|continuar|continua|proceder|proseguir|acepto|aceptar|adelante|va|vale|bien|exacto|exactos|asi es|es correcto|son correctos|de acuerdo|deacuerdo|afirmativo|yes|claro|obvio|todo bien|esta bien)\b/.test(t)
  );
}

/** ¿Es un "no / corregir" explícito a la confirmación de datos? */
function isNegative(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  return (
    /^2\b/.test(t) ||
    /\b(no|nel|nop|corregir|corregi|corrige|corregilo|incorrecto|incorrectos|esta mal|estan mal|mal|equivocado|error|editar|cambiar|modificar|rehacer|de nuevo)\b/.test(t)
  );
}

/** Saludo / charla / audio sin datos ("buenos días", "hola", "probando"…). */
function isSmallTalk(text: string): boolean {
  const t = norm(text);
  if (!t) return true;
  return /^(hola+|ola|oi|ey+|hey|holis|buenas|buen[oa]s? (dias?|tardes?|noches?)|buen dia|que tal|qué tal|q(ue|é)? (pasa|onda|hace[sn]?|hay|mas)|q onda|como (estas|andas|va|te va|vas)|todo bien|saludos|gracias|test|prueba|probando|probrando|ping|hello|hi+|estas ahi|hay alguien|start|empezar|iniciar)$/.test(t);
}

/** Agradecimiento / muletilla ("gracias", "ok", "dale perfecto", "muchas gracias", 👍). */
const ACK_WORDS = new Set([
  'gracias', 'graciass', 'graciasss', 'ok', 'okk', 'oka', 'okey', 'okay', 'oki', 'dale', 'de', 'nada',
  'perfecto', 'perfe', 'joya', 'barbaro', 'genial', 'buenisimo', 'buenazo', 'buenisima', 'entendido',
  'copiado', 'recibido', 'vale', 'va', 'listo', 'bien', 'excelente', 'muchas', 'mil', 'muy', 'gracia',
  'tuanis', 'aguyje', 'aguije', 'tranqui', 'oka', 'okis',
  // PT / EN (antes "obrigado" / "thanks" mostraban el menú entero)
  'obrigado', 'obrigada', 'valeu', 'beleza', 'muito', 'show', 'thanks', 'thank', 'you', 'thx', 'ty', 'great', 'cool', 'fine', 'much', 'perfect',
]);
function isAck(text: string): boolean {
  const t = norm(text)
    .replace(/[^\p{L}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return false;
  const words = t.split(' ');
  if (words.length < 1 || words.length > 4) return false;
  return words.every((w) => ACK_WORDS.has(w));
}

/** ¿El texto parece un nombre y apellido reales (no un saludo ni un número)? */
function looksLikeFullName(text: string): boolean {
  const t = (text || '').trim();
  if (!t || /\d/.test(t) || t.length < 5 || t.length > 60) return false;
  if (isSmallTalk(t) || isResetCmd(t) || isAffirmative(t) || isNegative(t)) return false;
  const words = t.split(/\s+/).filter((w) => /\p{L}{2,}/u.test(w));
  return words.length >= 2 && words.length <= 6;
}

// Condiciones médicas del Paso 6 — editables desde /admin (tabla MedicalConditionOption).
// Si la tabla está vacía o falla, se usa esta lista por defecto (incluye "Válvulas cardíacas").
type CondOpt = { code: string; labelEs: string; labelGn: string };
const DEFAULT_CONDITIONS: CondOpt[] = [
  { code: 'DIABETES', labelEs: 'Diabetes', labelGn: 'Diabetes' },
  { code: 'EPILEPSIA', labelEs: 'Epilepsia', labelGn: 'Epilepsia' },
  { code: 'HIPERTENSION', labelEs: 'Hipertensión Arterial', labelGn: 'Hipertensión' },
  { code: 'MARCAPASOS', labelEs: 'Marcapasos / Cardiopatía', labelGn: "Marcapasos / Ñe'ãrasy" },
  { code: 'VALVULAS', labelEs: 'Válvulas cardíacas', labelGn: 'Válvulas cardíacas' },
];
/** Etiquetas PT/EN de las condiciones por defecto (las que cargue el admin con otro código salen en español). */
const COND_PT: Record<string, string> = {
  DIABETES: 'Diabetes', EPILEPSIA: 'Epilepsia', HIPERTENSION: 'Hipertensão arterial',
  MARCAPASOS: 'Marca-passo / Cardiopatia', VALVULAS: 'Válvulas cardíacas',
};
const COND_EN: Record<string, string> = {
  DIABETES: 'Diabetes', EPILEPSIA: 'Epilepsy', HIPERTENSION: 'High blood pressure',
  MARCAPASOS: 'Pacemaker / Heart disease', VALVULAS: 'Heart valves',
};
async function getConditionOptions(): Promise<CondOpt[]> {
  try {
    const rows = await prisma.medicalConditionOption.findMany({
      where: { active: true },
      orderBy: { sortOrder: 'asc' },
    });
    // "Ninguna / Mba'eve" no es una condición: el bot agrega esa opción aparte.
    const filtered = rows.filter(
      (r) => !/ningun|mba.?eve|^none$/i.test(`${r.labelEs} ${r.labelGn} ${r.code}`)
    );
    if (filtered.length) {
      return filtered.map((r) => ({ code: r.code, labelEs: r.labelEs, labelGn: r.labelGn }));
    }
  } catch {
    /* tabla nueva / DB no disponible → fallback */
  }
  return DEFAULT_CONDITIONS;
}

/**
 * Reconoce, dentro de un texto libre ("tengo hipertensión", "ya no tengo
 * diabetes"), a cuál condición del picklist se refiere (comparando contra
 * labelEs/labelGn de las opciones activas, incluidas las que agregó el
 * admin). Devuelve null si no matchea ninguna.
 */
async function matchConditionLabel(text: string): Promise<string | null> {
  const opts = await getConditionOptions();
  const t = norm(text);
  if (!t) return null;
  for (const o of opts) {
    if (t.includes(norm(o.labelEs)) || t.includes(norm(o.labelGn))) return o.labelEs;
  }
  return null;
}

/** ¿La frase pide QUITAR la condición (en vez de agregarla)? */
function isRemoveConditionCmd(text: string): boolean {
  return /\b(ya no tengo|ya no|saqu[eé]|sac[aá]|quit[aá]|elimin[aá]|borr[aá])\b/i.test(text);
}

/** Aplica un alta/baja de condición médica sobre `emergencyConditions` (JSON array string). */
async function applyConditionChange(userId: string, current: string | null, label: string, remove: boolean): Promise<string[]> {
  let list: string[] = [];
  try { list = current ? JSON.parse(current) : []; } catch { list = []; }
  const next = remove ? list.filter((c) => c !== label) : list.includes(label) ? list : [...list, label];
  await prisma.user.update({ where: { id: userId }, data: { emergencyConditions: JSON.stringify(next) } });
  return next;
}

/**
 * Pedido EXPLÍCITO de empezar el registro de cero. Solo esto borra lo cargado
 * de alguien que todavía no es socio: "menu", "cancelar", "salir" o "inicio"
 * a mitad del registro (o con el pago pendiente) NO lo mandan al paso 1.
 */
function isHardResetCmd(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  return /^(reiniciar|reinicio|reiniciar todo|empezar de nuevo|empezar de cero|empezar de vuelta|volver a empezar|comenzar de nuevo|arrancar de nuevo|start over|restart|reset|recomecar|comecar de novo|reiniciar cadastro)$/.test(t);
}

/** Comando global disponible en CUALQUIER paso: volver a empezar / menú. */
function isResetCmd(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  return /^(reiniciar|reinicio|reiniciar todo|empezar de nuevo|empezar de cero|empezar de vuelta|volver a empezar|comenzar de nuevo|arrancar de nuevo|de nuevo|otra vez|start over|restart|reset|cancelar|salir|menu|menu principal|inicio|volver al inicio)$/.test(t);
}

// ============================================================================
// TIMEOUT DE INACTIVIDAD — si alguien queda a mitad de un paso (registro o un
// sub-flujo de miembro activo: cargar un documento, armar un recordatorio…) y
// desaparece, no se lo deja clavado esperando esa misma respuesta para
// siempre. A los 5 minutos sin mensajes, el PRÓXIMO mensaje que mande — sea
// cual sea — dispara un saludo con dónde había quedado y la opción de seguir
// ahí o empezar de nuevo, en vez de reprocesar ese mensaje como si fuera la
// respuesta a una pregunta que quizás ya ni recuerda.
// ============================================================================
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** Aceptación de los Términos (STEP1B_TERMS), sobre texto ya pasado por `norm()`. */
const TERMS_ACCEPT_RE = /\b(acepto|aceito|i accept|accept|de acuerdo|si acepto|sim aceito|yes)\b/;

/** Pasos "a mitad de camino": tienen datos parciales que se pierden si se reinicia sin avisar. */
const MID_FLOW_STATES = new Set([
  'STEP1B_TERMS', 'STEP1C_LINK_NUM', 'STEP2_DOCUMENT', 'STEP2_CONFIRM_CI', 'STEP3_CONTACT',
  'STEP4_ADDRESS', 'STEP5_EMAIL', 'STEP6_CONDITIONS', 'STEP6_OTHER_TEXT', 'STEP6B_BLOOD',
  'STEP7_PIN', 'STEP7B_RECOVERY', 'STEP8_PAYMENT',
  'ACTIVE_UPLOAD_MED', 'ACTIVE_UPLOAD_RX', 'ACTIVE_UPLOAD_STUDY', 'ACTIVE_RX_CONFIRM', 'ACTIVE_ASK_CATEGORY',
  'ACTIVE_LINK_PHONE', 'ACTIVE_FREE_UPDATE',
  'ACTIVE_REMIND_NAME', 'ACTIVE_REMIND_SCHED', 'ACTIVE_REMIND_LAST',
  'ACTIVE_REMIND_DOSE', 'ACTIVE_REMIND_WHEN', 'ACTIVE_REMIND_LEAD', 'ACTIVE_REMIND_RANGE', 'ACTIVE_REMIND_CONFIRM',
  'ACTIVE_REMIND_EDIT_PICK',
  'ACTIVE_CHURN_REASON', 'ACTIVE_CHURN_OFFER', 'ACTIVE_CHURN_FINAL', 'ACTIVE_CHURN_CONFIRM_DELETE',
]);

const PENDING_STEP_LABEL: Record<string, { es: string; pt: string; en: string }> = {
  STEP1B_TERMS: { es: 'Aceptar los Términos y Condiciones', pt: 'Aceitar os Termos e Condições', en: 'Accept the Terms and Conditions' },
  STEP1C_LINK_NUM: { es: 'Confirmar tu número de WhatsApp', pt: 'Confirmar seu número de WhatsApp', en: 'Confirm your WhatsApp number' },
  STEP2_DOCUMENT: { es: 'Subir la foto de tu cédula', pt: 'Enviar a foto do seu documento', en: 'Upload a photo of your ID card' },
  STEP2_CONFIRM_CI: { es: 'Confirmar los datos de tu cédula', pt: 'Confirmar os dados do seu documento', en: 'Confirm your ID card details' },
  STEP3_CONTACT: { es: 'Cargar tu contacto de emergencia', pt: 'Cadastrar seu contato de emergência', en: 'Add your emergency contact' },
  STEP4_ADDRESS: { es: 'Escribir tu dirección', pt: 'Informar seu endereço', en: 'Type your address' },
  STEP5_EMAIL: { es: 'Escribir tu email', pt: 'Informar seu email', en: 'Type your email' },
  STEP6_CONDITIONS: { es: 'Elegir tus condiciones médicas y alergias', pt: 'Escolher suas condições médicas e alergias', en: 'Choose your medical conditions and allergies' },
  STEP6_OTHER_TEXT: { es: 'Contarme tus condiciones o alergias', pt: 'Contar suas condições ou alergias', en: 'Tell me your conditions or allergies' },
  STEP6B_BLOOD: { es: 'Elegir tu grupo sanguíneo', pt: 'Escolher seu tipo sanguíneo', en: 'Choose your blood type' },
  STEP7_PIN: { es: 'Elegir tu PIN de seguridad de 4 dígitos', pt: 'Escolher seu PIN de segurança de 4 dígitos', en: 'Choose your 4-digit security PIN' },
  STEP7B_RECOVERY: { es: 'Confirmar tu Clave de Recuperación', pt: 'Confirmar sua Chave de Recuperação', en: 'Confirm your Recovery Key' },
  STEP8_PAYMENT: { es: 'Elegir tu plan de pago', pt: 'Escolher seu plano de pagamento', en: 'Choose your payment plan' },
  ACTIVE_UPLOAD_MED: { es: 'Subir la foto o PDF de tu medicamento', pt: 'Enviar a foto ou PDF do seu medicamento', en: 'Upload the photo or PDF of your medication' },
  ACTIVE_UPLOAD_RX: { es: 'Subir la foto de tu receta', pt: 'Enviar a foto da sua receita', en: 'Upload the photo of your prescription' },
  ACTIVE_UPLOAD_STUDY: { es: 'Subir tu estudio o análisis', pt: 'Enviar seu exame ou análise', en: 'Upload your test result or analysis' },
  ACTIVE_RX_CONFIRM: { es: 'Confirmar los medicamentos leídos de tu receta', pt: 'Confirmar os medicamentos lidos da receita', en: 'Confirm the medications read from your prescription' },
  ACTIVE_ASK_CATEGORY: { es: 'Decirme qué tipo de documento mandaste', pt: 'Dizer que tipo de documento você enviou', en: 'Tell me what kind of document you sent' },
  ACTIVE_EDIT_DELDOC: { es: 'Elegir qué estudio o receta borrar', pt: 'Escolher qual exame ou receita apagar', en: 'Choose which test result or prescription to delete' },
  ACTIVE_EDIT_DELMED: { es: 'Elegir qué medicamento quitar', pt: 'Escolher qual medicamento remover', en: 'Choose which medication to remove' },
  ACTIVE_LINK_PHONE: { es: 'Confirmar tu número real de WhatsApp', pt: 'Confirmar seu número real de WhatsApp', en: 'Confirm your real WhatsApp number' },
  ACTIVE_FREE_UPDATE: { es: 'Contarme qué querés actualizar de tu ficha', pt: 'Dizer o que você quer atualizar no seu perfil', en: 'Tell me what you want to update in your record' },
  ACTIVE_DOWNLOAD_MENU: { es: 'Elegir qué querés descargar', pt: 'Escolher o que você quer baixar', en: 'Choose what you want to download' },
  ACTIVE_DOWNLOAD_RANGE: { es: 'Decirme de qué fechas querés la descarga', pt: 'Dizer de que datas você quer o download', en: 'Tell me which dates you want to download' },
  ACTIVE_REMINDER: { es: 'Recordatorios de medicación', pt: 'Lembretes de medicação', en: 'Medication reminders' },
  ACTIVE_APPOINTMENTS: { es: 'Citas y turnos médicos', pt: 'Consultas médicas', en: 'Medical appointments' },
  ACTIVE_REMIND_NAME: { es: 'Decirme el nombre del medicamento o turno', pt: 'Dizer o nome do medicamento ou consulta', en: 'Tell me the name of the medication or appointment' },
  ACTIVE_REMIND_SCHED: { es: 'Decirme cada cuánto lo tomás', pt: 'Dizer de quanto em quanto tempo você toma', en: 'Tell me how often you take it' },
  ACTIVE_REMIND_LAST: { es: 'Decirme cuándo fue la última toma', pt: 'Dizer quando foi a última dose', en: 'Tell me when you last took it' },
  ACTIVE_REMIND_DOSE: { es: 'Decirme la dosis', pt: 'Dizer a dose', en: 'Tell me the dose' },
  ACTIVE_REMIND_WHEN: { es: 'Decirme el día y hora del turno', pt: 'Dizer o dia e a hora da consulta', en: 'Tell me the day and time of the appointment' },
  ACTIVE_REMIND_LEAD: { es: 'Decirme con cuánta anticipación avisar', pt: 'Dizer com quanta antecedência avisar', en: 'Tell me how far in advance to remind you' },
  ACTIVE_REMIND_RANGE: { es: 'Decirme desde y hasta cuándo te aviso', pt: 'Dizer de quando até quando avisar', en: 'Tell me from when until when to remind you' },
  ACTIVE_REMIND_CONFIRM: { es: 'Confirmar el recordatorio (Sí / No)', pt: 'Confirmar o lembrete (Sim / Não)', en: 'Confirm the reminder (Yes / No)' },
  ACTIVE_REMIND_EDIT_PICK: { es: 'Decirme qué campo querés cambiar', pt: 'Dizer qual campo você quer mudar', en: 'Tell me which field you want to change' },
  ACTIVE_CHURN_REASON: { es: 'Contarme por qué querés dar de baja tu Bio-Pass', pt: 'Contar por que você quer cancelar seu Bio-Pass', en: 'Tell me why you want to cancel your Bio-Pass' },
  ACTIVE_CHURN_OFFER: { es: 'Responder si querés tus 15 días de gracia (Sí / No)', pt: 'Responder se você quer seus 15 dias de cortesia (Sim / Não)', en: 'Answer whether you want your 15 courtesy days (Yes / No)' },
  ACTIVE_CHURN_FINAL: { es: 'Elegir entre pausar tu cuenta o borrarla definitivamente', pt: 'Escolher entre pausar sua conta ou apagá-la definitivamente', en: 'Choose between pausing your account or deleting it permanently' },
  ACTIVE_CHURN_CONFIRM_DELETE: { es: 'Confirmar el borrado definitivo escribiendo CONFIRMAR', pt: 'Confirmar a exclusão definitiva escrevendo CONFIRMAR', en: 'Confirm the permanent deletion by typing CONFIRMAR' },
};

/** Descripción corta de "en qué pregunta había quedado" para el mensaje de timeout. */
function pendingStepLabel(state: string, lang: 'es' | 'gn' | 'pt' | 'en'): string {
  const entry = PENDING_STEP_LABEL[state];
  if (!entry) return lang === 'pt' ? 'Completar o passo em que você estava' : lang === 'en' ? 'Finish the step you were on' : 'Completar el paso donde estabas';
  return lang === 'pt' ? entry.pt : lang === 'en' ? entry.en : entry.es;
}

/**
 * "borra los recordatorios y turnos" / "eliminá todos mis turnos" / "borrá todo".
 * Baja MASIVA de recordatorios. Devuelve el alcance o null si no aplica.
 * NO matchea "borrar 2" (baja individual del submenú) salvo que diga "todos".
 */
function bulkReminderDeleteScope(text: string, inReminderCtx: boolean): 'ALL' | 'MED' | 'APPT' | null {
  const t = norm(text);
  if (!/\b(borra\w*|elimina\w*|quita\w*|saca\w*|cancela\w*|limpia\w*)\b/.test(t)) return null;
  if (/\d/.test(t) && !/\b(todos?|todas?)\b/.test(t)) return null; // "borrar 2" → baja individual
  const all = /\b(todos?|todas?)\b/.test(t);
  const med = /\brecordatorios\b/.test(t) || /\balarmas\b/.test(t) || (all && /\brecordatorio\b/.test(t));
  const appt = /\bturnos\b/.test(t) || /\bcitas\b/.test(t) || /\bagenda\b/.test(t) || (all && /\b(turno|cita)\b/.test(t));
  if (med && appt) return 'ALL';
  if (med) return 'MED';
  if (appt) return 'APPT';
  if (all && inReminderCtx) return 'ALL';
  if (all && /\b(recordatorio|alarma|turno|cita|horario|agenda)\b/.test(t)) return 'ALL';
  return null;
}

/**
 * Extrae nombre / teléfono / relación de una línea de contacto de emergencia,
 * TOLERANTE a cualquier separador (o ninguno). Antes se hacía
 * `text.split(/[,:\-]/)` — si el usuario escribía el teléfono con "+" y
 * espacios en vez de guiones (p. ej. "Lorena Franco +595 981 380 730
 * (Familiar)", sin coma), el split no partía nada, TODO el texto quedaba
 * como "nombre" y el teléfono caía en el placeholder de relleno
 * "0981000000" — guardando un contacto de emergencia con el número
 * INVENTADO, sin avisar. Ahora se busca el teléfono con regex donde sea
 * que esté (7+ dígitos, tolera +/espacios/puntos/guiones) y se saca la
 * relación entre paréntesis al final; lo que sobra es el nombre.
 */
function parseContactLine(text: string): { name: string; phone: string | null; relationship: string } {
  let t = (text || '').trim();
  let relationship = 'Familiar';
  const relMatch = t.match(/\(([^)]+)\)\s*$/);
  if (relMatch) {
    relationship = relMatch[1].trim().slice(0, 40) || 'Familiar';
    t = t.slice(0, relMatch.index).trim();
  }
  const phoneMatch = t.match(/(\+?\d[\d\s.\-]{6,15}\d)/);
  let phone: string | null = null;
  if (phoneMatch && phoneMatch.index !== undefined) {
    phone = phoneMatch[1].replace(/[^\d+]/g, '');
    t = (t.slice(0, phoneMatch.index) + ' ' + t.slice(phoneMatch.index + phoneMatch[0].length)).trim();
  }
  // Parentesco SIN paréntesis ("Ana Gómez 0981123456 hermana", "mi mamá Ana …"):
  // antes quedaba pegado al nombre ("Ana Gómez hermana") y la relación en "Familiar".
  if (!relMatch) {
    const REL_RE =
      /\b(mi\s+|minha\s+|meu\s+|my\s+)?(mam[aá]|madre|pap[aá]|padre|herman[oa]|espos[oa]|marido|mujer|novi[oa]|pareja|hij[oa]|t[ií][oa]|abuel[oa]|prim[oa]|sobrin[oa]|amig[oa]|vecin[oa]|suegr[oa]|cu[ñn]ad[oa]|m[ãa]e|pai|irm[ãa]o?|filh[oa]|av[óo]|namorad[oa]|wife|husband|mother|mom|father|dad|brother|sister|son|daughter|friend|partner)\b/i;
    const rm = t.match(REL_RE);
    if (rm && rm.index !== undefined) {
      const word = rm[2];
      relationship = word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
      t = (t.slice(0, rm.index) + ' ' + t.slice(rm.index + rm[0].length)).trim();
    }
  }
  const name = t.replace(/^[,:;\-\s]+|[,:;\-\s]+$/g, '').replace(/[,;]\s*[,;]/g, ',').replace(/\s{2,}/g, ' ').trim() || 'Contacto de Emergencia';
  return { name, phone, relationship };
}

/**
 * Teléfono de un contacto de emergencia en formato internacional cuando el titular
 * es de Paraguay: "0981 123 456" → "595981123456" (así se guarda el del titular).
 * Antes el de la opción [8] quedaba "0981…" y el del registro igual; para un
 * extranjero que escanea el QR, o para mandarle WhatsApp, hace falta el +595.
 * Solo toca el formato móvil local 09XXXXXXXX; el resto se deja como vino.
 */
export function normContactPhone(phone: string | null | undefined, ownerPhone?: string | null): string | null {
  if (!phone) return phone ?? null;
  const p = String(phone).replace(/[^\d+]/g, '');
  const owner = String(ownerPhone || '').replace(/\D/g, '');
  const ownerPy = !owner || owner.startsWith('595');
  if (ownerPy && /^09\d{8}$/.test(p)) return '595' + p.slice(1);
  if (/^\+\d{8,15}$/.test(p)) return p.slice(1);
  return p;
}

/** Disparador global de recuperación de PIN. */
function isRecoverPinCmd(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  return /\b(recuperar pin|recupera pin|olvide mi pin|olvide el pin|olvide mi clave|perdi mi pin|perdi el pin|no recuerdo mi pin|resetear mi pin|recuperar mi pin|forgot my pin|reset my pin|recover pin|esqueci meu pin|esqueci minha senha|recuperar minha senha)\b/.test(t);
}

/** ¿Pregunta por el precio o los planes? (ES / PT / EN / GN) */
export function isPriceQuestion(text: string): boolean {
  const t = norm(text);
  if (!t || t.split(/\s+/).length > 14) return false;
  if (/\b(medicament\w*|remedio|pastilla|estudio|analisis|receta|consulta|turno|cita)\b/.test(t)) return false;
  return (
    /\b(precio|precios|costo|costos|tarifa|tarifas|mensualidad|preco|precos|pricing|price|hepy)\b/.test(t) ||
    /\bcuanto (cuesta|sale|vale|cobran|cobra|se paga|hay que pagar|tengo que pagar|debo pagar|pago|seria)\b/.test(t) ||
    /\bcuanto (es|esta|sale) (el|la|un|una)? ?(plan|cuota|mensualidad|servicio|suscripcion|anual|mensual|bio ?pass|renovacion)\b/.test(t) ||
    /\b(que|cual) (es el )?(precio|costo|valor)\b/.test(t) ||
    /\b(quanto custa|quanto e|how much)\b/.test(t)
  );
}

/** ¿Pide su link/código de la promo "traé un cliente"? */
export function isPromoRequest(text: string): boolean {
  const t = norm(text);
  if (!t || t.split(/\s+/).length > 14) return false;
  return (
    /^(promo|promocion|promociones|invitar|invitacion|referidos?|referir|mi codigo|mi link)$/.test(t) ||
    /\b(promo\w*|mes gratis|meses gratis|codigo de (invitacion|referido|promo)|link de invitacion)\b/.test(t) ||
    /\b(invit\w+|tra(er|igo|e)|recomend\w+|refer\w+) (a )?(un|una|unos|mis|mi|otro|otra|alguien)? ?(amig\w*|client\w*|famil\w*|person\w*|conocid\w*|alguien)\b/.test(t)
  );
}

/** ¿Quiere pagar / renovar o saber hasta cuándo tiene el servicio? */
export function isRenewRequest(text: string): boolean {
  const t = norm(text);
  if (!t || t.split(/\s+/).length > 12) return false;
  return (
    /^(pagar|pago|renovar|renovacion|renuevo|mi plan|mi suscripcion|vencimiento)$/.test(t) ||
    /\b(renov\w+|quiero pagar|como (pago|puedo pagar|hago para pagar|se paga)|donde (pago|puedo pagar)|formas? de pago|medios? de pago|pagar (mi|la|el) (cuota|plan|suscripcion|mensualidad|bio ?pass))\b/.test(t) ||
    /\b(cuando|hasta cuando) (se )?(vence|vencio|venceria|tengo|dura|caduca)\b.{0,25}\b(bio ?pass|plan|suscripcion|servicio|cuenta|cuota|pago)\b/.test(t) ||
    /\b(cuando vence|hasta cuando tengo) (mi|el|la)? ?(bio ?pass|plan|suscripcion|servicio|cuenta)\b/.test(t)
  );
}

const OTP_TTL_MS = 10 * 60 * 1000;
/** Genera un código de 6 dígitos y lo persiste hasheado en OtpCode (key = phone o "email:<id>"). */
async function issueOtp(key: string): Promise<string> {
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  await prisma.otpCode.updateMany({
    where: { phoneNumber: key, purpose: 'PROFILE_CHANGE', consumedAt: null },
    data: { consumedAt: new Date() },
  });
  await prisma.otpCode.create({
    data: {
      phoneNumber: key,
      codeHash: await bcrypt.hash(code, 10),
      purpose: 'PROFILE_CHANGE',
      expiresAt: new Date(Date.now() + OTP_TTL_MS),
    },
  });
  return code;
}
/** Verifica y consume un código. */
async function checkOtp(key: string, code: string): Promise<boolean> {
  const row = await prisma.otpCode.findFirst({
    where: { phoneNumber: key, purpose: 'PROFILE_CHANGE', consumedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!row || row.expiresAt.getTime() < Date.now()) return false;
  const ok = await bcrypt.compare(String(code || '').trim(), row.codeHash);
  await prisma.otpCode.update({
    where: { id: row.id },
    data: ok ? { consumedAt: new Date() } : { attempts: { increment: 1 } },
  });
  return ok;
}


/**
 * Comandos escritos en portugués o inglés → la palabra que entiende el motor.
 * Solo mensajes cortos que son EXACTAMENTE un comando (no toca frases libres).
 */
function commandAlias(body: string): string {
  const raw = body.trim();
  if (!raw || raw.length > 40) return body;
  const t = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.!¡?¿]+$/g, '').trim();
  const exact: Record<string, string> = {
    pronto: 'listo', done: 'listo', finished: 'listo', ready: 'listo',
    sair: 'salir', exit: 'salir', quit: 'salir',
    cancel: 'cancelar',
    renew: 'renovar',
    pay: 'pagar',
    notificacoes: 'notificaciones', notifications: 'notificaciones',
    home: 'inicio',
    tudo: 'todo', everything: 'todo',
    all: 'todos',
    view: 'ver', see: 'ver', show: 'ver',
    sempre: 'siempre', always: 'siempre', forever: 'siempre',
    'ja tomei': 'ya tomé', tomei: 'ya tomé', 'i took it': 'ya tomé', 'took it': 'ya tomé', 'i took': 'ya tomé', 'i took my medication': 'ya tomé',
    'foi um erro': 'fue un error', 'foi engano': 'fue un error', 'sem querer': 'fue un error',
    'it was a mistake': 'fue un error', 'by mistake': 'fue un error', mistake: 'fue un error',
    nenhuma: 'ninguna', nenhum: 'ninguno', none: 'ninguna',
    sim: 'si', 'i accept': 'acepto', aceito: 'acepto',
  };
  if (exact[t]) return exact[t];
  // "<verbo> N" y "<verbo> todos"
  const m = t.match(/^([a-z]+)\s+(\d{1,2}|todos|todas|tudo|all)$/);
  if (m) {
    const verbs: Record<string, string> = {
      apagar: 'borrar', excluir: 'borrar', remover: 'borrar', delete: 'borrar', remove: 'borrar',
      pause: 'pausar', stop: 'parar',
      ativar: 'activar', reativar: 'activar', activate: 'activar', resume: 'activar', reactivate: 'activar', enable: 'activar',
      edit: 'editar', alterar: 'editar', change: 'editar',
    };
    const v = verbs[m[1]] || m[1];
    const n = /^\d/.test(m[2]) ? m[2] : 'todos';
    if (verbs[m[1]] || n !== m[2]) return `${v} ${n}`;
  }
  return body;
}

export class BotStateMachine {
  /**
   * Main dispatch entry point for WhatsApp conversational engine
   */
  /**
   * Punto de entrada. Cada mensaje se atiende con su propio "idioma en curso"
   * (ver config/i18n: los textos con T(es, pt, en) salen en el idioma del
   * usuario) y los comandos escritos en portugués o inglés se traducen a los que
   * entiende el motor ("DONE" → "listo", "stop 1" → "parar 1", …).
   */
  public static handleMessage(msg: InboundMessage): Promise<BotResponse> {
    const body = commandAlias(msg.body || '');
    const m = body === msg.body ? msg : { ...msg, body };
    return runWithLang(() => BotStateMachine.handleMessageInner(m));
  }

  private static async handleMessageInner(msg: InboundMessage): Promise<BotResponse> {
    const rawPhone = msg.from.replace(/[^0-9]/g, '');
    const cleanText = (msg.body || '').trim();

    // 1. Fetch user or initialize placeholder.
    // Para contactos "@lid" (WhatsApp no expone el número real), `rawPhone`
    // son los dígitos del lid, no un teléfono real. Si un admin corrigió
    // después el `phoneNumber` a mano (para que el usuario pueda entrar a la
    // web con su número real), el próximo mensaje de ese mismo lid ya no
    // matchea por `phoneNumber` — pero SÍ matchea por `whatsappJid`, que
    // guarda el jid completo ("<lid>@lid") que quedó grabado en un mensaje
    // anterior. Sin este fallback, ese usuario quedaría "duplicado": el bot
    // le crearía una cuenta nueva desde cero en su próximo mensaje.
    let user = await prisma.user.findFirst({
      where: { OR: [{ phoneNumber: rawPhone }, { whatsappJid: { startsWith: `${rawPhone}@` } }] },
      include: {
        emergencyContacts: true,
        subscriptions: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    setCurrentLang(user?.language);

    // Confirmación de un pago por alias desde el WhatsApp de cobranzas: "OK BIO-…".
    // Solo por WhatsApp real (el asistente web no verifica de quién es el número)
    // y solo desde los números cargados en el panel (pay.admin.whatsapp).
    const okPay = cleanText.match(/^\s*(ok|confirmar|confirmo|confirmado|pagado|acreditar|acreditado|aprobar)\s+(BIO-\d+-\d+)\s*$/i);
    if (okPay && msg.channel !== 'web') {
      const { adminWhatsapp } = await PaymentService.getPaymentMethods();
      const mine = [rawPhone, (user?.phoneNumber || '').replace(/\D/g, '')].filter(Boolean);
      if (adminWhatsapp.some((a) => mine.includes(a))) {
        const ref = okPay[2].toUpperCase();
        const ord = await prisma.paymentOrder.findUnique({ where: { referenceCode: ref }, include: { user: { select: { fullName: true } } } });
        if (!ord) return { replyText: `❌ No existe ninguna orden *${ref}*. Revisá el código.` };
        if (ord.status === 'PAID') return { replyText: `ℹ️ La orden *${ref}* ya estaba acreditada.` };
        const ok = await PaymentService.handlePaymentSuccess(ref);
        return {
          replyText: ok
            ? `✅ Pago *${ref}* acreditado. ${ord.user?.fullName || 'El titular'} ya tiene su Bio-Pass activo y recibió el aviso.`
            : `❌ No pude acreditar *${ref}*. Probá desde el panel → Pagos.`,
        };
      }
    }

    // Check if user doesn't exist
    if (!user) {
      user = await prisma.user.create({
        data: {
          phoneNumber: rawPhone,
          onboardingState: 'STEP1_WELCOME',
          status: 'PENDING_PAYMENT',
          language: 'ES',
        },
        include: {
          emergencyContacts: true,
          subscriptions: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      });

      // Si el primer mensaje ya trae una pregunta de verdad ("¿de qué se
      // trata?", "¿cuánto cuesta?", "¿qué incluye?") en vez de un simple
      // saludo, se responde eso primero — no hace falta empujar directo el
      // menú de idiomas. La persona puede seguir preguntando (el mismo gate
      // sigue activo en STEP1_WELCOME) y decide sola cuándo registrarse.
      const LANG_MENU0 = `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`;
      // Llegó con el link de un titular (promo "traé un cliente"): queda anotado quién lo invitó.
      const invitedBy0 = await ReferralService.attach(user.id, ReferralService.findCode(cleanText)).catch(() => null);
      if (invitedBy0) {
        return {
          replyText:
            T(`👋 *¡Hola! Bienvenido a Doorway Cortex Bio-Pass* — tu pasaporte médico de emergencia.\n\n` +
            `🎁 Venís invitado por *${invitedBy0}*. ¡Qué bueno!\n\n` +
            `${await PaymentService.priceText('es')}\n\n` +
            `_El registro dura menos de 3 minutos. Elegí tu idioma para empezar:_\n${LANG_MENU0}`, `👋 *Olá! Bem-vindo ao Doorway Cortex Bio-Pass* — seu passaporte médico de emergência.\n\n` +
            `🎁 Você veio convidado por *${invitedBy0}*. Que ótimo!\n\n` +
            `${await PaymentService.priceText('pt')}\n\n` +
            `_O cadastro leva menos de 3 minutos. Escolha seu idioma para começar:_\n${LANG_MENU0}`, `👋 *Hi! Welcome to Doorway Cortex Bio-Pass* — your emergency medical passport.\n\n` +
            `🎁 You were invited by *${invitedBy0}*. Great!\n\n` +
            `${await PaymentService.priceText('en')}\n\n` +
            `_Sign-up takes less than 3 minutes. Choose your language to start:_\n${LANG_MENU0}`),
        };
      }
      if (isPriceQuestion(cleanText)) {
        return {
          replyText:
            T(`👋 *¡Hola! Bienvenido a Doorway Cortex Bio-Pass* — tu pasaporte médico de emergencia.\n\n` +
            `${await PaymentService.priceText('es')}\n\n` +
            `_Cuando quieras registrarte (dura menos de 3 minutos), elegí tu idioma:_\n${LANG_MENU0}`, `👋 *Olá! Bem-vindo ao Doorway Cortex Bio-Pass* — seu passaporte médico de emergência.\n\n` +
            `${await PaymentService.priceText('pt')}\n\n` +
            `_Quando quiser se cadastrar (leva menos de 3 minutos), escolha seu idioma:_\n${LANG_MENU0}`, `👋 *Hi! Welcome to Doorway Cortex Bio-Pass* — your emergency medical passport.\n\n` +
            `${await PaymentService.priceText('en')}\n\n` +
            `_Whenever you want to sign up (it takes less than 3 minutes), choose your language:_\n${LANG_MENU0}`),
        };
      }
      const c0 = norm(cleanText);
      const isLangChoice0 = c0 === '1' || c0 === '2' || c0 === '3' || c0 === '4' || /espanol|guarani|portug|brasil|ingles|english/.test(c0);
      // "deseo más información" / "¿qué es Bio-Pass?" (ej. el botón de WhatsApp de la web):
      // respuesta cálida y simple, sin jerga técnica.
      if (!isLangChoice0 && wantsBioPassInfo(c0)) {
        return { replyText: BIOPASS_PRESENTACION };
      }
      // "¿qué especialidades/doctores hay?" (aún sin registrarse) → mostramos el catálogo.
      if (!isLangChoice0) {
        const m0 = catalogListMode(c0);
        if (m0) {
          const cat = await doctorCatalogText(m0);
          if (cat) return { replyText: T(`${cat}\n\n_Para reservar necesitás registrarte (menos de 3 minutos). Elegí tu idioma:_\n${LANG_MENU0}`, `${cat}\n\n_Para agendar, você precisa se cadastrar (menos de 3 minutos). Escolha seu idioma:_\n${LANG_MENU0}`, `${cat}\n\n_To book, you need to sign up (less than 3 minutes). Choose your language:_\n${LANG_MENU0}`) };
        }
      }
      if (!isLangChoice0 && !isSmallTalk(cleanText) && cleanText.trim().length >= 4) {
        const ai = await askNiro(cleanText, { scope: 'PRE_REGISTRO', lang: 'es' });
        if (ai) {
          return {
            replyText:
              T(`👋 *¡Hola! Bienvenido a Doorway Cortex Bio-Pass* — tu pasaporte médico de emergencia.\n\n` +
              `${ai}\n\n` +
              `_Cuando quieras registrarte (dura menos de 3 minutos), elegí tu idioma:_\n` +
              `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`, `👋 *Olá! Bem-vindo ao Doorway Cortex Bio-Pass* — seu passaporte médico de emergência.\n\n` +
              `${ai}\n\n` +
              `_Quando quiser se cadastrar (leva menos de 3 minutos), escolha seu idioma:_\n` +
              `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`, `👋 *Hi! Welcome to Doorway Cortex Bio-Pass* — your emergency medical passport.\n\n` +
              `${ai}\n\n` +
              `_Whenever you want to sign up (it takes less than 3 minutes), choose your language:_\n` +
              `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`),
          };
        }
      }

      return {
        replyText:
          T(`👋 *¡Hola! Bienvenido a Doorway Cortex Bio-Pass* — tu pasaporte médico de emergencia.\n` +
          `👋 *Mba'éichapa! Terereg̃uahẽ Doorway Cortex Bio-Pass-pe* — nde pasaporte médico emergencia-pegua.\n` +
          `👋 *Olá! Bem-vindo ao Doorway Cortex Bio-Pass* — seu passaporte médico de emergência.\n` +
          `👋 *Hi! Welcome to Doorway Cortex Bio-Pass* — your emergency medical passport.\n\n` +
          `⏱️ El registro dura menos de 3 minutos / O cadastro leva menos de 3 minutos / Takes under 3 minutes.\n\n` +
          `*Elegí tu idioma · Eiporavo nde ñe'ẽ · Escolha seu idioma · Choose your language:*\n` +
          `*[1]* Español 🇪🇸 / 🇵🇾\n` +
          `*[2]* Guaraní 🇵🇾\n` +
          `*[3]* Português 🇧🇷\n` +
          `*[4]* English 🇬🇧\n\n` +
          `_Respondé con 1, 2, 3 o 4._`, `👋 *¡Hola! Bienvenido a Doorway Cortex Bio-Pass* — tu pasaporte médico de emergencia.\n` +
          `👋 *Mba'éichapa! Terereg̃uahẽ Doorway Cortex Bio-Pass-pe* — nde pasaporte médico emergencia-pegua.\n` +
          `👋 *Olá! Bem-vindo ao Doorway Cortex Bio-Pass* — seu passaporte médico de emergência.\n` +
          `👋 *Hi! Welcome to Doorway Cortex Bio-Pass* — your emergency medical passport.\n\n` +
          `⏱️ El registro dura menos de 3 minutos / O cadastro leva menos de 3 minutos / Takes under 3 minutes.\n\n` +
          `*Elegí tu idioma · Eiporavo nde ñe'ẽ · Escolha seu idioma · Choose your language:*\n` +
          `*[1]* Español 🇪🇸 / 🇵🇾\n` +
          `*[2]* Guaraní 🇵🇾\n` +
          `*[3]* Português 🇧🇷\n` +
          `*[4]* English 🇬🇧\n\n` +
          `_Responda com 1, 2, 3 ou 4._`, `👋 *¡Hola! Bienvenido a Doorway Cortex Bio-Pass* — tu pasaporte médico de emergencia.\n` +
          `👋 *Mba'éichapa! Terereg̃uahẽ Doorway Cortex Bio-Pass-pe* — nde pasaporte médico emergencia-pegua.\n` +
          `👋 *Olá! Bem-vindo ao Doorway Cortex Bio-Pass* — seu passaporte médico de emergência.\n` +
          `👋 *Hi! Welcome to Doorway Cortex Bio-Pass* — your emergency medical passport.\n\n` +
          `⏱️ El registro dura menos de 3 minutos / O cadastro leva menos de 3 minutos / Takes under 3 minutes.\n\n` +
          `*Elegí tu idioma · Eiporavo nde ñe'ẽ · Escolha seu idioma · Choose your language:*\n` +
          `*[1]* Español 🇪🇸 / 🇵🇾\n` +
          `*[2]* Guaraní 🇵🇾\n` +
          `*[3]* Português 🇧🇷\n` +
          `*[4]* English 🇬🇧\n\n` +
          `_Reply with 1, 2, 3 or 4._`),
      };
    }

    // Helper to get / save temporary onboarding buffer
    const getTempData = () => {
      try {
        return user?.onboardingData ? JSON.parse(user.onboardingData) : {};
      } catch {
        return {};
      }
    };

    const updateState = async (newState: string, extraData?: any, userUpdates?: any) => {
      const mergedData = { ...getTempData(), ...(extraData || {}) };
      await prisma.user.update({
        where: { id: user!.id },
        data: {
          onboardingState: newState,
          onboardingData: JSON.stringify(mergedData),
          ...(userUpdates || {}),
        },
      });
    };

    const state = user.onboardingState;

    // Marca de actividad — se usa para el timeout de inactividad de más abajo.
    // Se lee ANTES de pisarla (así idleMs mide el hueco real) y se persiste ya
    // mismo, sin esperar; no debe demorar ni romper la respuesta si falla.
    const lastInteractionAt = user.lastInteractionAt;
    const now = new Date();
    prisma.user.update({ where: { id: user.id }, data: { lastInteractionAt: now } }).catch(() => undefined);

    // Idioma del usuario. `tr()` toma ES y GN siempre; PT/EN son opcionales y, si
    // falta la traducción de un texto puntual, cae a ES (nunca deja el mensaje vacío).
    const lang: 'es' | 'gn' | 'pt' | 'en' =
      user.language === 'GN' ? 'gn' : user.language === 'PT' ? 'pt' : user.language === 'EN' ? 'en' : 'es';
    setCurrentLang(lang);
    const tr = (es: string, gn: string, pt?: string, en?: string) =>
      lang === 'gn' ? gn : lang === 'pt' ? pt ?? es : lang === 'en' ? en ?? es : es;

    // Promo "traé un cliente": si todavía no pagó nunca y menciona un código de
    // invitación en cualquier paso del registro, queda anotado quién lo invitó.
    let invitedBy: string | null = null;
    if (user.status === 'PENDING_PAYMENT' && !user.referredById && cleanText) {
      invitedBy = await ReferralService.attach(user.id, ReferralService.findCode(cleanText)).catch(() => null);
    }

    // Meta-pregunta "¿estoy registrado?" / "¿tengo cuenta?" en CUALQUIER momento
    // (incluso a mitad del registro): se contesta con el estado real, sin consumir el
    // paso en curso. Antes, estando en un paso del registro (ej. subir cédula), esta
    // pregunta se tomaba como dato y respondía "no pude leer tu cédula".
    if (
      !msg.mediaBuffer &&
      cleanText &&
      norm(cleanText).split(/\s+/).length <= 10 &&
      /(\b(estoy|estas|ya\s+estoy|ya\s+estas)\s+(registrad|inscrit))|tengo\s+(una\s+)?cuenta|ya\s+(soy|estoy)\s+(socio|miembr|usuari|registrad)|si\s+estoy\s+registrad|estoy\s+registrad/.test(norm(cleanText))
    ) {
      const activeM = user.status === 'ACTIVE';
      const inactive = user.status === 'EXPIRED' || user.status === 'CANCELLED' || user.status === 'PAUSED';
      const ph = user.phoneNumber || '';
      return {
        replyText: activeM
          ? tr(
              `✅ *Sí, ya estás registrado.*\nEl número *${ph}* tiene una cuenta *ACTIVA* en Bio-Pass.\n\nIngresá en *bio-pass.cnid.com.py* con tu número y tu PIN. Escribí *MENU* para ver las opciones.`,
              `✅ *Heẽ, reĩma registrado.* Pe número *${ph}* oguereko cuenta *ACTIVA*.`, `✅ *Sim, você já está cadastrado.*\nO número *${ph}* tem uma conta *ATIVA* no Bio-Pass.\n\nAcesse *bio-pass.cnid.com.py* com seu número e seu PIN. Digite *MENU* para ver as opções.`, `✅ *Yes, you're already registered.*\nThe number *${ph}* has an *ACTIVE* Bio-Pass account.\n\nLog in at *bio-pass.cnid.com.py* with your number and your PIN. Type *MENU* to see the options.`
            )
          : inactive
            ? tr(
                `📋 El número *${ph}* ya está registrado, pero la cuenta está *${user.status === 'PAUSED' ? 'EN PAUSA' : 'VENCIDA/INACTIVA'}*.\nEscribí *RENOVAR* para reactivarla.`,
                `📋 Pe número *${ph}* oĩma registrado, ha cuenta ndoikovéima.`, `📋 O número *${ph}* já está cadastrado, mas a conta está *${user.status === 'PAUSED' ? 'PAUSADA' : 'VENCIDA/INATIVA'}*.\nDigite *RENOVAR* para reativá-la.`, `📋 The number *${ph}* is already registered, but the account is *${user.status === 'PAUSED' ? 'PAUSED' : 'EXPIRED/INACTIVE'}*.\nType *RENEW* to reactivate it.`
              )
            : tr(
                `📝 *Todavía no terminaste el registro.*\nEl número *${ph}* ya está empezado, pero falta completarlo (toma menos de 3 minutos). Seguí respondiendo acá para terminar — o escribí *2* para empezar de nuevo.`,
                `📝 *Nerefinalizái gueteri ne registro.* Pe número *${ph}* oñepyrũma, péro ndaikatúi gueteri.`, `📝 *Você ainda não terminou o cadastro.*\nO número *${ph}* já foi iniciado, mas falta completar (leva menos de 3 minutos). Continue respondendo aqui para terminar — ou digite *2* para começar de novo.`, `📝 *You haven't finished signing up yet.*\nThe number *${ph}* has already been started, but it still needs to be completed (it takes less than 3 minutes). Keep replying here to finish — or type *2* to start over.`
              ),
      };
    }

    // Comprobante de una transferencia / alias: se guarda en la orden pendiente y
    // se avisa a cobranzas. No activa solo: lo confirma una persona.
    const receiveProof = async (buffer: Buffer, filename?: string, mime?: string): Promise<BotResponse> => {
      const f = (filename || '').toLowerCase();
      const m = (mime || '').toLowerCase();
      const ext = m.includes('pdf') || f.endsWith('.pdf') ? 'pdf' : m.includes('png') || f.endsWith('.png') ? 'png' : m.includes('webp') ? 'webp' : 'jpg';
      const r = await PaymentService.attachProof(user!.id, buffer, ext, mime);
      if (!r) {
        return { replyText: tr('No encontré una orden de pago pendiente a tu nombre. Escribí *PAGAR* y te paso los datos.', 'Ndajuhúi orden de pago. Ehai *PAGAR*.', 'Não encontrei nenhuma ordem de pagamento pendente no seu nome. Digite *PAGAR* e eu te passo os dados.', 'I couldn\'t find a pending payment order in your name. Type *PAY* and I\'ll send you the details.') };
      }
      if (r.forAppointment) {
        return {
          replyText: tr(
            `🧾 *Recibí tu comprobante de la consulta.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\nLo verificamos y, apenas se confirme el pago, tu reserva queda *confirmada* y le aviso al doctor.`,
            `🧾 *Ahupytýma ne comprobante.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}`,
            `🧾 *Recebi o comprovante da consulta.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\nVamos verificar e, assim que o pagamento for confirmado, sua reserva fica *confirmada* e eu aviso o médico.`,
            `🧾 *Got the receipt for your appointment.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\nWe'll verify it and, once the payment is confirmed, your booking is *confirmed* and I'll notify the doctor.`
          ),
        };
      }
      return {
        replyText: tr(
          `🧾 *Recibí tu comprobante.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\n` +
            `Lo verificamos y, apenas se confirme que el pago entró, tu Bio-Pass queda activo y te aviso por acá.\n_En horario hábil suele demorar pocas horas._`,
          `🧾 *Ahupytýma ne comprobante.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\n_Rohecháta ha romomarandúta._`,
          `🧾 *Recebi seu comprovante.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\n` +
            `Vamos verificar e, assim que o pagamento for confirmado, seu Bio-Pass fica ativo e aviso por aqui.`,
          `🧾 *Got your receipt.*\n\n💰 ${r.formattedAmount}\n🔢 Ref. ${r.referenceCode}\n\n` +
            `We'll verify it and, as soon as the payment is confirmed, your Bio-Pass is activated and I'll let you know here.`
        ),
      };
    };

    // Datos para pagar la renovación (reutiliza la orden pendiente; no crea una por mensaje).
    const renewalInfo = async (intro: string): Promise<BotResponse> => {
      const order = await PaymentService.getRenewalOrder(user!.id);
      return { replyText: `${intro}\n\n${PaymentService.payBlock(order, lang)}\n\n🔢 _Ref. ${order.referenceCode}_` };
    };

    // "¿Cuánto cuesta?" en cualquier momento: se contesta con los precios reales,
    // sin IA y sin mover el paso en el que está la persona.
    if (!msg.mediaBuffer && !msg.routed && isPriceQuestion(cleanText)) {
      const isMember = user.status === 'ACTIVE' || state.startsWith('ACTIVE');
      const tail =
        T(state === 'STEP1_WELCOME' || state === 'UNREGISTERED'
          ? `_Cuando quieras registrarte, elegí tu idioma:_\n*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`
          : isMember
            ? tr('_Escribí *RENOVAR* para ver cómo pagar, o *MENU* para las opciones._', '_Ehai *RENOVAR* térã *MENU*._', '_Escreva *RENOVAR* para ver como pagar, ou *MENU*._', '_Type *RENEW* to see how to pay, or *MENU*._')
            : user.status === 'CANCELLED' || user.status === 'EXPIRED'
              ? tr('_Escribí *PAGAR* y te paso los datos para reactivar tu cuenta._', '_Ehai *PAGAR*._', '_Escreva *PAGAR* para reativar sua conta._', '_Type *PAGAR* to reactivate your account._')
              : tr('_Seguimos con tu registro: respondé lo último que te pedí._', '_Jasegi: embohovái pe ajerure va\'ekue._', '_Continuamos seu cadastro: responda o último que pedi._', "_Let's continue your sign-up: answer my last question._"), state === 'STEP1_WELCOME' || state === 'UNREGISTERED'
          ? `_Quando quiser se cadastrar, escolha seu idioma:_\n*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`
          : isMember
            ? tr('_Escribí *RENOVAR* para ver cómo pagar, o *MENU* para las opciones._', '_Ehai *RENOVAR* térã *MENU*._', '_Escreva *RENOVAR* para ver como pagar, ou *MENU*._', '_Type *RENEW* to see how to pay, or *MENU*._')
            : user.status === 'CANCELLED' || user.status === 'EXPIRED'
              ? tr('_Escribí *PAGAR* y te paso los datos para reactivar tu cuenta._', '_Ehai *PAGAR*._', '_Escreva *PAGAR* para reativar sua conta._', '_Type *PAGAR* to reactivate your account._')
              : tr('_Seguimos con tu registro: respondé lo último que te pedí._', '_Jasegi: embohovái pe ajerure va\'ekue._', '_Continuamos seu cadastro: responda o último que pedi._', "_Let's continue your sign-up: answer my last question._"), state === 'STEP1_WELCOME' || state === 'UNREGISTERED'
          ? `_Whenever you want to sign up, choose your language:_\n*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`
          : isMember
            ? tr('_Escribí *RENOVAR* para ver cómo pagar, o *MENU* para las opciones._', '_Ehai *RENOVAR* térã *MENU*._', '_Escreva *RENOVAR* para ver como pagar, ou *MENU*._', '_Type *RENEW* to see how to pay, or *MENU*._')
            : user.status === 'CANCELLED' || user.status === 'EXPIRED'
              ? tr('_Escribí *PAGAR* y te paso los datos para reactivar tu cuenta._', '_Ehai *PAGAR*._', '_Escreva *PAGAR* para reativar sua conta._', '_Type *PAGAR* to reactivate your account._')
              : tr('_Seguimos con tu registro: respondé lo último que te pedí._', '_Jasegi: embohovái pe ajerure va\'ekue._', '_Continuamos seu cadastro: responda o último que pedi._', "_Let's continue your sign-up: answer my last question._"));
      return { replyText: `${await PaymentService.priceText(lang)}\n\n${tail}` };
    }

    // Nota de voz que no se pudo transcribir (audio cortado, ilegible, o falló el
    // servicio): sin esto, `cleanText` queda vacío y se procesa igual que un
    // silencio real — cae en "hola"/smalltalk y el bot contesta cualquier cosa
    // que no tiene nada que ver con lo que la persona realmente dijo.
    if (msg.audioTranscriptionFailed && !cleanText) {
      return {
        replyText: tr(
          '🎤 No pude entender tu audio (se cortó o no se escuchó bien). ¿Podés escribirlo, o grabarlo de nuevo más cerca del micrófono?',
          "🎤 Ndaikatui aikuaa nde audio (ojekytĩ térã ndoikuaaporãi). Ehai, térã embojevy grabación.",
          '🎤 Não consegui entender seu áudio (cortou ou não ficou claro). Pode escrever, ou gravar de novo mais perto do microfone?',
          "🎤 I couldn't understand your voice note (it cut out or was unclear). Could you type it, or record it again closer to the mic?"
        ),
      };
    }

    // ------------------------------------------------------------------------
    // TIMEOUT DE INACTIVIDAD (ver bloque MID_FLOW_STATES más arriba). Si quedó
    // a mitad de un paso y no contestó nada en 5+ minutos, el próximo mensaje
    // no se reprocesa como respuesta a la pregunta pendiente — primero se le
    // avisa dónde había quedado y se le da a elegir seguir ahí o arrancar de
    // nuevo. `awaitingTimeoutChoice` recuerda que ya se lo preguntamos, para
    // no repetir el aviso en cada mensaje mientras decide.
    // ------------------------------------------------------------------------
    const timeoutTempData = getTempData();
    const isMidFlowState = MID_FLOW_STATES.has(state);
    const awaitingTimeoutChoice = !!timeoutTempData._timeoutPromptShown;
    let forceRestartFromTimeout = false;

    // El cartel sale SOLO si el mensaje es un saludo suelto ("hola", "buenas").
    // Antes salía con CUALQUIER mensaje tras 5 min — se tragaba pedidos concretos
    // ("pasame si tengo alguna cita pendiente" → "¡Hola de nuevo! ¿seguir o empezar
    // de nuevo?"), fotos de recetas que nunca se guardaban, y "gracias". Un pedido
    // o una respuesta real se procesa directo: el intérprete de intención decide
    // si responde el paso pendiente o es algo nuevo.
    const isGreetingOnly = !!cleanText && isSmallTalk(cleanText) && !/graci|aguyj|obrigad|valeu|thank|thx/.test(norm(cleanText));
    if (
      isMidFlowState &&
      !msg.routed &&
      !msg.mediaBuffer &&
      isGreetingOnly &&
      !awaitingTimeoutChoice &&
      lastInteractionAt &&
      now.getTime() - lastInteractionAt.getTime() > IDLE_TIMEOUT_MS
    ) {
      await updateState(state, { _timeoutPromptShown: true });
      return {
        replyText:
          `👋 ${tr('¡Hola de nuevo!', "Mba'éichapa jey!", 'Olá de novo!', 'Hi again!')} ` +
          tr(
            'Pasó un buen rato sin noticias tuyas — habías quedado en:',
            "Are heta ohasa nde reikuaaukái'ỹre — reime hague:",
            'Faz um tempo sem novidades suas — você tinha ficado em:',
            "It's been a while — you were at:"
          ) +
          `\n\n📍 *${pendingStepLabel(state, lang)}*\n\n` +
          tr(
            '*[1]* Seguir donde quedé\n*[2]* Empezar de nuevo',
            "*[1]* Asegui upégui\n*[2]* Ñepyrũ jey",
            '*[1]* Continuar de onde parei\n*[2]* Começar de novo',
            '*[1]* Continue where I left off\n*[2]* Start over'
          ),
      };
    }

    // "aceito"/"acepto" en el paso de Términos ES la respuesta del paso, no un
    // "sí, seguir" al cartel de inactividad: antes se lo comía el cartel
    // ("Beleza, vamos continuar") y los Términos quedaban sin aceptar.
    const answersTermsStep = state === 'STEP1B_TERMS' && TERMS_ACCEPT_RE.test(norm(cleanText));
    if (isMidFlowState && awaitingTimeoutChoice) {
      if (!answersTermsStep && (/^1$/.test(cleanText.trim()) || (isAffirmative(cleanText) && !isAck(cleanText)))) {
        // "Seguir donde quedé" — persistido de una (no alcanza con mutar el
        // objeto en memoria: si no se guarda acá, el flag queda "true" en la
        // base y el PRÓXIMO mensaje real vuelve a caer en este mismo cartel).
        await updateState(state, { _timeoutPromptShown: false });
        return {
          replyText:
            `👍 ${tr('Dale, seguimos.', "Néike, jasegi.", 'Beleza, vamos continuar.', "Sure, let's continue.")}\n\n📍 *${pendingStepLabel(state, lang)}*`,
        };
      }
      if (/^2$/.test(cleanText.trim()) || isNegative(cleanText) || isHardResetCmd(cleanText)) {
        // "Empezar de nuevo" — se deja pasar al comando global de reinicio de
        // más abajo, que ya sabe resetear bien según user.status.
        forceRestartFromTimeout = true;
      } else {
        // Ni sí ni no: lo más probable es que ya esté respondiendo la
        // pregunta pendiente directamente — no se lo interrumpe. Se limpia el
        // flag en memoria (para que el resto de este mismo request lo vea
        // resuelto) Y se persiste ya mismo, sin esperar — así, sea cual sea el
        // camino que tome el resto del procesamiento (incluso uno que no
        // vuelva a llamar a updateState), el próximo mensaje no cae de nuevo acá.
        timeoutTempData._timeoutPromptShown = false;
        user.onboardingData = JSON.stringify(timeoutTempData);
        prisma.user.update({ where: { id: user.id }, data: { onboardingData: JSON.stringify(timeoutTempData) } }).catch(() => undefined);
      }
    }

    // Comando global — funciona en CUALQUIER paso del registro: "reiniciar",
    // "empezar de nuevo", "volver a empezar", "menu", "cancelar", "de nuevo"…
    // Para un miembro ACTIVO no se borra nada: se lo lleva a su menú.
    // Tampoco se reinicia a quien ya fue socio y está vencido (período de gracia),
    // en espera por falta de pago o en pausa: antes un simple "menu" lo mandaba a
    // registrarse de cero. Vencido = sigue con su menú; en espera / pausa = lo
    // atiende su bloque propio más abajo.
    const heldAccount = user.status === 'CANCELLED' || user.status === 'PAUSED';
    if ((isResetCmd(cleanText) || forceRestartFromTimeout) && !heldAccount) {
      if (user.status === 'ACTIVE' || user.status === 'EXPIRED') {
        // Miembro activo: no se toca su ficha. Se lo deja en el menú.
        // `updateState` MEZCLA con los datos guardados → hay que bajar a mano el
        // flag del cartel de inactividad, o sobrevive al reinicio.
        await updateState('ACTIVE_MEMBER', { _timeoutPromptShown: false });
        // "menu"/"inicio"/"volver al inicio"/"opciones" YA significan "mostrame
        // el menú" — devolverles "escribí MENU" acá era un loop infinito: al
        // escribir "menu" de nuevo, esta misma rama volvía a matchear (menu
        // también dispara isResetCmd) y nunca se llegaba a mostrar el menú
        // real. Para esos casos puntuales NO se corta acá: se deja caer al
        // bloque de miembro activo de más abajo, que arma el menú real.
        if (!/^(menu|men[uú]|men[uú] principal|inicio|volver al inicio|opciones)$/.test(norm(cleanText))) {
          return {
            replyText:
              T(`🔄 *Listo, volviste al menú principal.*\n\n` +
              `Escribí *MENU* para ver tus opciones, o directamente lo que querés hacer ` +
              `(ej: "subir estudio", "agregar medicación", "cambiar contacto").`, `🔄 *Pronto, você voltou ao menu principal.*\n\n` +
              `Escreva *MENU* para ver suas opções, ou diretamente o que você quer fazer ` +
              `(ex: "enviar exame", "adicionar medicação", "mudar contato").`, `🔄 *Done, you're back at the main menu.*\n\n` +
              `Type *MENU* to see your options, or just tell me what you want to do ` +
              `(e.g. "upload test result", "add medication", "change contact").`),
          };
        }
      } else if (
        !forceRestartFromTimeout &&
        !isHardResetCmd(cleanText) &&
        state !== 'STEP1_WELCOME' &&
        state !== 'UNREGISTERED'
      ) {
        // "menu" / "cancelar" / "salir" / "inicio" de alguien que todavía no es
        // socio: antes lo mandaban al paso 1 y perdía todo lo cargado (hasta con
        // la orden de pago ya generada). Ahora: con el pago pendiente lo atiende
        // su bloque (le recuerda cómo pagar); a mitad del registro se le
        // recuerda el paso y cómo empezar de cero si de verdad quiere.
        if (state !== 'AWAITING_PAYMENT_CONFIRMATION') {
          return {
            replyText:
              tr(
                'Todavía no terminaste tu registro — estabas en:',
                "Nemohu'ã gueteri nde registro — reime hague:",
                'Você ainda não terminou seu cadastro — você estava em:',
                "You haven't finished signing up yet — you were at:"
              ) +
              `\n\n📍 *${pendingStepLabel(state, lang)}*\n\n` +
              tr(
                '_Respondé eso para seguir, o escribí *REINICIAR* para empezar de cero._',
                '_Embohovái upéva jasegi hag̃ua, térã ehai *REINICIAR* eñepyrũ jey hag̃ua._',
                '_Responda isso para continuar, ou escreva *REINICIAR* para começar do zero._',
                '_Answer that to continue, or type *RESTART* to start from scratch._'
              ),
          };
        }
      } else {
        // REINICIAR de verdad: se borra lo cargado. `updateState` MEZCLA con lo
        // guardado (nombre, contacto, email, condiciones, el flag del cartel de
        // inactividad…) y el contacto de emergencia del paso 3 quedaba en la
        // base → al registrarse de nuevo, contactos duplicados y datos viejos.
        await prisma.emergencyContact.deleteMany({ where: { userId: user.id } });
        await prisma.user.update({
          where: { id: user.id },
          data: { onboardingState: 'STEP1_WELCOME', onboardingData: JSON.stringify({}) },
        });
        return {
          replyText:
            `🔄 *Empezamos de nuevo · Ñepyrũ jey · Recomeçar · Start over.*\n\n` +
            `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧\n\n` +
            `_Escribí *REINICIAR* en cualquier momento para volver acá._`,
        };
      }
    }

    // ==========================================
    // RECUPERACIÓN DE PIN (comando global)
    // ==========================================
    if (isRecoverPinCmd(cleanText) && !state.startsWith('RECOVER_PIN_')) {
      if (!user.pinHash) {
        return { replyText: tr(`Todavía no tenés un PIN configurado. Escribí *MENU* para registrarte.`, `Nderehai gueteri PIN. Ehai *MENU*.`, `Você ainda não tem um PIN. Escreva *MENU* para se cadastrar.`, `You don't have a PIN yet. Type *MENU* to register.`) };
      }
      if (!user.recoveryKeyHash) {
        return {
          replyText: tr(
            `Tu cuenta se creó antes de la Clave de Recuperación, así que este método no está disponible.\n` +
              `Escribí a *${config.supportEmail}* para un reseteo verificado por un administrador.`,
            `Nde cuenta oñemoheñói Clave de Recuperación mboyve. Ehai *${config.supportEmail}*.`,
            `Sua conta foi criada antes da Chave de Recuperação. Escreva para *${config.supportEmail}* para um reset verificado.`,
            `Your account predates the Recovery Key. Email *${config.supportEmail}* for an admin-verified reset.`
          ),
        };
      }
      const waCode = await issueOtp(rawPhone);
      // El OTP por email es la 2ª capa del PRD — solo si hay SMTP configurado y el
      // usuario tiene correo. Si no, se recupera con OTP de WhatsApp + selfie + Recovery Key.
      const useEmail = EmailService.enabled && !!user.email;
      let emailLine = '';
      if (useEmail) {
        const emCode = await issueOtp(`email:${user.id}`);
        emailLine = tr(
          `\n📧 Te enviamos otro código a *${user.email}*.`,
          `\n📧 Romondo ambue código *${user.email}* -pe.`,
          `\n📧 Enviamos outro código para *${user.email}*.`,
          `\n📧 We sent another code to *${user.email}*.`
        );
        EmailService.send({
          to: user.email!,
          subject: T('Bio-Pass — Código de recuperación de PIN', 'Bio-Pass — Código de recuperação do PIN', 'Bio-Pass — PIN recovery code'),
          template: 'generic',
          html: T(`<p>Tu código de recuperación de PIN es:</p><h2 style="letter-spacing:4px">${emCode}</h2><p>Vence en 10 minutos. Si no lo pediste, ignorá este correo.</p>`, `<p>Seu código de recuperação do PIN é:</p><h2 style="letter-spacing:4px">${emCode}</h2><p>Ele vence em 10 minutos. Se você não pediu, ignore este e-mail.</p>`, `<p>Your PIN recovery code is:</p><h2 style="letter-spacing:4px">${emCode}</h2><p>It expires in 10 minutes. If you didn't request it, please ignore this email.</p>`),
        }).catch((e) => console.error('[recover] email OTP failed:', e?.message));
      }
      await updateState('RECOVER_PIN_OTP', { recStartedAt: Date.now(), recHasEmail: useEmail });
      return {
        replyText: tr(
          `🔓 *Recuperación de PIN*\n\n` +
            `Código por WhatsApp: *${waCode}*` + emailLine + `\n\n` +
            (useEmail
              ? `Respondé con *los dos códigos* separados por espacio (ej: 123456 654321).`
              : `Respondé con ese código.`) +
            `\n\nEscribí *CANCELAR* para salir.`,
          `🔓 *PIN Recuperación*\n\nCódigo WhatsApp rupive: *${waCode}*` + emailLine + `\n\n` +
            (useEmail ? `Embohovái *mokõive código* espacio-pe.` : `Embohovái upe código.`) + `\n\n*CANCELAR* resei hag̃ua.`,
          `🔓 *Recuperação de PIN*\n\nCódigo por WhatsApp: *${waCode}*` + emailLine + `\n\n` +
            (useEmail ? `Responda com *os dois códigos* separados por espaço (ex: 123456 654321).` : `Responda com esse código.`) +
            `\n\nEscreva *CANCELAR* para sair.`,
          `🔓 *PIN Recovery*\n\nWhatsApp code: *${waCode}*` + emailLine + `\n\n` +
            (useEmail ? `Reply with *both codes* separated by a space (e.g. 123456 654321).` : `Reply with that code.`) +
            `\n\nType *CANCEL* to exit.`
        ),
      };
    }

    if (state === 'RECOVER_PIN_OTP') {
      if (/^(cancelar|cancel|salir)$/.test(norm(cleanText))) {
        await updateState(user.status === 'ACTIVE' ? 'ACTIVE_MEMBER' : 'STEP1_WELCOME', {});
        return { replyText: tr(`Recuperación cancelada.`, `Recuperación oñemboyke.`, `Recuperação cancelada.`, `Recovery cancelled.`) };
      }
      const tmp = getTempData();
      const codes = (cleanText.match(/\d{4,8}/g) || []);
      const okWa = codes[0] ? await checkOtp(rawPhone, codes[0]) : false;
      const okEmail = tmp.recHasEmail ? (codes[1] ? await checkOtp(`email:${user.id}`, codes[1]) : false) : true;
      if (!okWa || !okEmail) {
        return {
          replyText: tr(
            `Códigos incorrectos o vencidos. Reintentá, o escribí *RECUPERAR PIN* para pedir nuevos.`,
            `Código ndoikói. Eha'ã jey térã ehai *RECUPERAR PIN*.`,
            `Códigos incorretos ou vencidos. Tente de novo ou escreva *RECUPERAR PIN* para novos.`,
            `Wrong or expired codes. Try again, or type *RECOVER PIN* for new ones.`
          ),
        };
      }
      await updateState('RECOVER_PIN_SELFIE', {});
      return {
        replyText: tr(
          `✅ Códigos verificados.\n\n📸 Ahora mandá una *selfie sosteniendo tu cédula* junto a un papel con la *fecha de hoy* escrita a mano.`,
          `✅ Código oĩporã.\n\n📸 Emondo peteĩ *selfie nde cédula reheve* ha peteĩ kuatia ko ára árape ojehai.`,
          `✅ Códigos verificados.\n\n📸 Agora envie uma *selfie segurando seu documento* junto a um papel com a *data de hoje* escrita à mão.`,
          `✅ Codes verified.\n\n📸 Now send a *selfie holding your ID* next to a paper with *today's date* handwritten.`
        ),
      };
    }

    if (state === 'RECOVER_PIN_SELFIE') {
      if (!msg.mediaBuffer) {
        return { replyText: tr(`Necesito la *foto (selfie con cédula y papel fechado)* para continuar.`, `Aikotevẽ pe *ta'anga* rehóvo.`, `Preciso da *foto (selfie com documento e papel datado)* para continuar.`, `I need the *photo (selfie with ID and dated paper)* to continue.`) };
      }
      const saved = await StorageService.saveFile('recovery_selfies', `rec_${user.id}_${Date.now()}.jpg`, msg.mediaBuffer);
      await updateState('RECOVER_PIN_KEY', { recSelfieUrl: saved.fileUrl });
      return {
        replyText: tr(
          `✅ Selfie recibida (queda para auditoría).\n\n🗝️ Ingresá tu *Clave de Recuperación de 16 caracteres* (con o sin guiones).`,
          `✅ Selfie og̃uahẽ.\n\n🗝️ Emoĩ nde *Clave de Recuperación 16 caracteres*.`,
          `✅ Selfie recebida (fica para auditoria).\n\n🗝️ Digite sua *Chave de Recuperação de 16 caracteres* (com ou sem hífens).`,
          `✅ Selfie received (kept for audit).\n\n🗝️ Enter your *16-character Recovery Key* (with or without dashes).`
        ),
      };
    }

    if (state === 'RECOVER_PIN_KEY') {
      const rk = ZeroKnowledgeSecurity.normalizeRecoveryKey(cleanText);
      if (rk.length !== 16) {
        return { replyText: tr(`La clave tiene *16 caracteres*. Revisá e ingresala de nuevo.`, `Clave oguereko *16 caracteres*.`, `A chave tem *16 caracteres*. Verifique e digite de novo.`, `The key has *16 characters*. Check and re-enter it.`) };
      }
      const match = user.recoveryKeyHash ? await bcrypt.compare(rk, user.recoveryKeyHash) : false;
      if (!match) {
        return { replyText: tr(`Esa Clave de Recuperación no coincide. Verificá que sea la que anotaste en el registro.`, `Ko clave ndoikói.`, `Essa Chave de Recuperação não confere. Verifique se é a que você anotou no cadastro.`, `That Recovery Key doesn't match. Make sure it's the one you saved at registration.`) };
      }
      await updateState('RECOVER_PIN_NEWPIN', { recKey: rk });
      return {
        replyText: tr(
          `✅ *Clave verificada.*\n\n🔐 Creá tu *PIN nuevo de 4 dígitos*.`,
          `✅ *Clave oĩporã.*\n\n🔐 Emoheñói *PIN pyahu 4 papapýgui*.`,
          `✅ *Chave verificada.*\n\n🔐 Crie seu *novo PIN de 4 dígitos*.`,
          `✅ *Key verified.*\n\n🔐 Create your *new 4-digit PIN*.`
        ),
      };
    }

    if (state === 'RECOVER_PIN_NEWPIN') {
      const m = cleanText.match(/\b\d{4}\b/);
      if (!m) {
        return { replyText: tr(`El PIN nuevo debe tener *4 dígitos*.`, `PIN pyahu oguerekova'erã *4 papapy*.`, `O novo PIN deve ter *4 dígitos*.`, `The new PIN must be *4 digits*.`) };
      }
      const newPin = m[0];
      const tmp = getTempData();
      const rk: string = tmp.recKey || '';
      let oldPin: string | null = null;
      try {
        const shards = await prisma.recoveryShard.findMany({
          where: { userId: user.id },
          orderBy: { shardIndex: 'asc' },
        });
        const sealed = shards.map((s) => s.shardData).join('');
        if (sealed && user.encryptionSalt) {
          oldPin = ZeroKnowledgeSecurity.openWithRecoveryKey(sealed, rk, user.encryptionSalt);
        }
      } catch (e: any) {
        console.error('[recover] no se pudo abrir el envelope:', e?.message);
      }

      const newSalt = ZeroKnowledgeSecurity.generateSalt(16);
      let newBlob: string;
      try {
        const plain =
          oldPin && user.encryptedMedicalBlob && user.encryptionSalt
            ? ZeroKnowledgeSecurity.decryptWithPin(user.encryptedMedicalBlob, oldPin, user.encryptionSalt)
            : { fullName: user.fullName, recoveredAt: new Date().toISOString(), consultationHistory: [] };
        newBlob = ZeroKnowledgeSecurity.encryptWithPin(plain, newPin, newSalt);
      } catch (e: any) {
        console.error('[recover] blob no recuperable, se crea uno nuevo:', e?.message);
        newBlob = ZeroKnowledgeSecurity.encryptWithPin(
          { fullName: user.fullName, recoveredAt: new Date().toISOString(), blobResetOnRecovery: true, consultationHistory: [] },
          newPin,
          newSalt
        );
      }

      const newPinHash = await ZeroKnowledgeSecurity.hashPin(newPin);
      const resealed = ZeroKnowledgeSecurity.sealWithRecoveryKey(newPin, rk, newSalt);
      const mid = Math.ceil(resealed.length / 2);

      await prisma.user.update({
        where: { id: user.id },
        data: {
          pinHash: newPinHash,
          encryptionSalt: newSalt,
          encryptedMedicalBlob: newBlob,
          webVaultInitialized: false,
          failedPinAttempts: 0,
          pinLockedUntil: null,
          onboardingState: user.status === 'ACTIVE' ? 'ACTIVE_MEMBER' : 'STEP8_PAYMENT',
          onboardingData: null,
        },
      });
      await prisma.recoveryShard.deleteMany({ where: { userId: user.id } });
      await prisma.recoveryShard.createMany({
        data: [
          { userId: user.id, shardIndex: 0, shardData: resealed.slice(0, mid) },
          { userId: user.id, shardIndex: 1, shardData: resealed.slice(mid) },
        ],
      });

      return {
        replyText: tr(
          `✅ *PIN restablecido.*\n\nYa podés usar tu nuevo PIN de 4 dígitos en la web y para desbloquear tu ficha.\n\n_Escribí *MENU* para ver tus opciones._`,
          `✅ *PIN oñemoambue.*\n\nIkatúma reiporu nde PIN pyahu.\n\n_Ehai *MENU*._`,
          `✅ *PIN redefinido.*\n\nJá pode usar seu novo PIN de 4 dígitos na web e para desbloquear sua ficha.\n\n_Escreva *MENU* para ver as opções._`,
          `✅ *PIN reset.*\n\nYou can now use your new 4-digit PIN on the web and to unlock your card.\n\n_Type *MENU* to see your options._`
        ),
      };
    }

    // ==========================================
    // ONBOARDING FLOW (100% SELF-SERVICE)
    // ==========================================

    // STEP 1: WELCOME & LANGUAGE
    if (state === 'STEP1_WELCOME' || state === 'UNREGISTERED') {
      const c = norm(cleanText);
      const isLangChoice =
        c === '1' || c === '2' || c === '3' || c === '4' ||
        /espanol|guarani|portug|brasil|ingles|english/.test(c);

      // Antes de elegir idioma (= arrancar el registro), se puede preguntar
      // libremente sobre el servicio — precio, seguridad, cómo funciona… —
      // sin que eso cuente como "no eligió, arranco en español igual".
      // Se queda en este mismo paso: puede seguir preguntando, y arranca el
      // registro recién cuando efectivamente elige un idioma.
      if (invitedBy) {
        return {
          replyText:
            T(`🎁 ¡Genial! Anoté que venís invitado por *${invitedBy}*.\n\n` +
            `_Para empezar tu registro (menos de 3 minutos), elegí tu idioma:_\n` +
            `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`, `🎁 Ótimo! Anotei que você veio convidado por *${invitedBy}*.\n\n` +
            `_Para começar seu cadastro (menos de 3 minutos), escolha seu idioma:_\n` +
            `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`, `🎁 Great! I noted that you were invited by *${invitedBy}*.\n\n` +
            `_To start your sign-up (less than 3 minutes), choose your language:_\n` +
            `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`),
        };
      }
      // "¿Qué es Bio-Pass?" / "deseo más información": respuesta cálida y simple (sin jerga).
      if (!isLangChoice && wantsBioPassInfo(c)) {
        return { replyText: BIOPASS_PRESENTACION };
      }
      const langMenuW = `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`;
      // Catálogo de doctores / "¿cómo reservo?" también DESPUÉS del primer mensaje
      // (antes solo se miraba en el primero: un "hola" y después "¿qué
      // especialidades hay?" se tomaba como "elegí español").
      if (!isLangChoice) {
        const mW = catalogListMode(c);
        if (mW) {
          const cat = await doctorCatalogText(mW);
          if (cat) return { replyText: T(`${cat}\n\n_Para reservar necesitás registrarte (menos de 3 minutos). Elegí tu idioma:_\n${langMenuW}`, `${cat}\n\n_Para agendar, você precisa se cadastrar (menos de 3 minutos). Escolha seu idioma:_\n${langMenuW}`, `${cat}\n\n_To book, you need to sign up (less than 3 minutes). Choose your language:_\n${langMenuW}`) };
        }
        if (wantsHowToReserve(c)) {
          return { replyText: `${comoReservarText()}\n\n${T('_Para reservar primero registrate. Elegí tu idioma:_', '_Para agendar, primeiro se cadastre. Escolha seu idioma:_', '_To book, sign up first. Choose your language:_')}\n${langMenuW}` };
        }
      }
      if (!isLangChoice && !isSmallTalk(cleanText) && cleanText.trim().length >= 4) {
        const ai = await askNiro(cleanText, { scope: 'PRE_REGISTRO', lang });
        if (ai) {
          return {
            replyText:
              T(`${ai}\n\n_Cuando quieras registrarte, elegí tu idioma:_\n` +
              `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`, `${ai}\n\n_Quando quiser se cadastrar, escolha seu idioma:_\n` +
              `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`, `${ai}\n\n_Whenever you want to sign up, choose your language:_\n` +
              `*[1]* Español 🇪🇸\n*[2]* Guaraní 🇵🇾\n*[3]* Português 🇧🇷\n*[4]* English 🇬🇧`),
          };
        }
      }

      // Sin elección de idioma ("hola", "oi", vacío…) NO se asume español: antes
      // un brasileño que reiniciaba y escribía "oi" quedaba registrándose en ES.
      if (!isLangChoice) {
        return {
          replyText:
            `🌐 *Elegí tu idioma · Eiporavo nde ñe'ẽ · Escolha seu idioma · Choose your language:*\n\n${langMenuW}\n\n` +
            `_Respondé con el número · Responda com o número · Reply with the number._`,
        };
      }

      // [1] ES · [2] GN · [3] PT · [4] EN
      const dbLang: 'ES' | 'GN' | 'PT' | 'EN' =
        c === '2' || c.includes('guarani') ? 'GN'
        : c === '3' || c.includes('portug') || c.includes('brasil') ? 'PT'
        : c === '4' || c.includes('ingl') || c.includes('english') ? 'EN'
        : 'ES';
      await updateState('STEP1B_TERMS', { language: dbLang }, { language: dbLang });
      setCurrentLang(dbLang);

      const termsUrl = termsUrlFor(dbLang);
      const idiomaMsg =
        dbLang === 'GN' ? "✅ *Ñe'ẽ: Guaraní.*"
        : dbLang === 'PT' ? '✅ *Idioma: Português.*'
        : dbLang === 'EN' ? '✅ *Language: English.*'
        : '✅ *Idioma: Español.*';

      return {
        replyText:
          `${idiomaMsg}\n\n` +
          trLang(dbLang, {
            es:
              `📄 *Términos y Condiciones*\n` +
              `Antes de empezar, leé y aceptá nuestros Términos:\n${termsUrl}\n\n` +
              `Respondé *ACEPTO* para continuar.`,
            gn:
              `📄 *Términos ha Condiciones*\n` +
              `Eñepyrũ mboyve, emoñe'ẽ ha eñemoneĩ ore Términos:\n${termsUrl}\n\n` +
              `Embohovái *ACEPTO* rehóvo.`,
            pt:
              `📄 *Termos e Condições*\n` +
              `Antes de começar, leia e aceite nossos Termos:\n${termsUrl}\n\n` +
              `Responda *ACEITO* para continuar.`,
            en:
              `📄 *Terms & Conditions*\n` +
              `Before we start, please read and accept our Terms:\n${termsUrl}\n\n` +
              `Reply *I ACCEPT* to continue.`,
          }),
      };
    }

    // STEP 1B: TERMS & CONDITIONS ACCEPTANCE (check obligatorio del PRD)
    if (state === 'STEP1B_TERMS') {
      const t = norm(cleanText);
      const accepted = TERMS_ACCEPT_RE.test(t) || t === '1';
      if (!accepted) {
        const termsUrl = termsUrlFor(lang);
        return {
          replyText: tr(
            `Para usar Bio-Pass necesitás aceptar los Términos:\n${termsUrl}\n\nRespondé *ACEPTO* para continuar.`,
            `Reiporu hag̃ua Bio-Pass eñemoneĩ va'erã Términos:\n${termsUrl}\n\nEmbohovái *ACEPTO*.`,
            `Para usar o Bio-Pass você precisa aceitar os Termos:\n${termsUrl}\n\nResponda *ACEITO* para continuar.`,
            `To use Bio-Pass you must accept the Terms:\n${termsUrl}\n\nReply *I ACCEPT* to continue.`
          ),
        };
      }
      // Contactos "@lid": WhatsApp no expone el número real → lo pedimos ACÁ, así
      // el registro queda con un número marcable (login web, panel admin, avisos).
      if (msg.isLid) {
        await updateState('STEP1C_LINK_NUM', {}, { termsAcceptedAt: new Date() });
        return {
          replyText: tr(
            `✅ *Términos aceptados.*\n\n` +
              `📱 *Paso 1 — Tu número de WhatsApp:*\n` +
              `Tu WhatsApp no me pasa tu número (pasa con algunas cuentas, por privacidad). ` +
              `Escribí tu *número completo con código de país*, sin espacios ni guiones (ej: *595981123456*). ` +
              `Lo necesito para tu acceso a la web y para avisarte del pago.`,
            `✅ *Términos oñeñemoneĩ.*\n\n` +
              `📱 *Paso 1 — Ne número WhatsApp:*\n` +
              `Ehai ne *número completo código de país reheve*, space'ỹre (techapyrã: *595981123456*).`,
            `✅ *Termos aceitos.*\n\n` +
              `📱 *Passo 1 — Seu número de WhatsApp:*\n` +
              `Seu WhatsApp não me passa o número. Escreva o *número completo com código do país*, ` +
              `sem espaços (ex: *595981123456*).`,
            `✅ *Terms accepted.*\n\n` +
              `📱 *Step 1 — Your WhatsApp number:*\n` +
              `Your WhatsApp doesn't share your number with me. Type your *full number with country code*, ` +
              `no spaces (e.g. *595981123456*).`
          ),
        };
      }
      await updateState('STEP2_DOCUMENT', {}, { termsAcceptedAt: new Date() });
      return {
        replyText: tr(
          `✅ *Términos aceptados.*\n\n` +
            `📸 *Paso 2/9 (Documento de Identidad):*\n` +
            `Enviá una *foto NÍTIDA de tu Cédula / Documento de Identidad* (frente y dorso). ` +
            `De ahí leemos tu nombre, número, fecha y lugar de nacimiento.`,
          `✅ *Términos oñeñemoneĩ.*\n\n` +
            `📸 *Paso 2/9 (Cédula):*\n` +
            `Emondo *ta'anga potĩ nde Cédula rehegua* (henondépe ha ijatukupépe). Upégui rolee opa nde mba'ekuaa.`,
          `✅ *Termos aceitos.*\n\n` +
            `📸 *Passo 2/9 (Documento de Identidade):*\n` +
            `Envie uma *foto NÍTIDA do seu documento* (frente e verso). ` +
            `Daí lemos seu nome, número, data e local de nascimento.`,
          `✅ *Terms accepted.*\n\n` +
            `📸 *Step 2/9 (ID Document):*\n` +
            `Send a *clear photo of your ID* (front and back). ` +
            `We'll read your name, number, date and place of birth from it.`
        ),
      };
    }

    // STEP 1C: número real de WhatsApp para contactos "@lid" (ver STEP1B_TERMS).
    if (state === 'STEP1C_LINK_NUM') {
      const step2Msg = tr(
        `📸 *Paso 2/9 (Documento de Identidad):*\n` +
          `Enviá una *foto NÍTIDA de tu Cédula* (frente y dorso).`,
        `📸 *Paso 2/9 (Cédula):*\nEmondo *ta'anga potĩ nde Cédula rehegua*.`,
        `📸 *Passo 2/9 (Documento):*\nEnvie uma *foto NÍTIDA do seu documento* (frente e verso).`,
        `📸 *Step 2/9 (ID Document):*\nSend a *clear photo of your ID* (front and back).`
      );

      // "OMITIR" / "no tengo" → seguimos con el id del lid (se puede vincular luego).
      if (/^\s*(omitir|saltar|skip|no tengo|despu[eé]s|luego|m[aá]s tarde)\b/i.test(cleanText)) {
        await updateState('STEP2_DOCUMENT', {});
        return { replyText: tr('Ok, seguimos. Podés vincular tu número más tarde escribiendo *VINCULAR*.\n\n', 'Ok.\n\n', 'Ok, seguimos.\n\n', 'Ok.\n\n') + step2Msg };
      }

      const typed = cleanText.replace(/[^0-9]/g, '').replace(/^0+/, '');
      const norm10 = typed.length === 9 && typed.startsWith('9') ? `595${typed}` : typed; // 9xx xxx xxx → 595...
      if (!/^\d{8,15}$/.test(norm10)) {
        return {
          replyText: tr(
            `Ese no parece un número válido. Escribilo completo, con código de país y sin espacios (ej: *595981123456*), o escribí *OMITIR*.`,
            `Ndaha'éi número oĩporãva. Ehai code de país reheve (techapyrã: *595981123456*), térã *OMITIR*.`,
            `Não parece um número válido. Escreva com código do país (ex: *595981123456*), ou *OMITIR*.`,
            `That doesn't look valid. Type it with country code (e.g. *595981123456*), or type *OMITIR*.`
          ),
        };
      }

      const clash = await prisma.user.findFirst({ where: { phoneNumber: norm10, NOT: { id: user.id } }, select: { id: true } });
      if (clash) {
        return {
          replyText: tr(
            `Ya hay otra cuenta con ese número. Verificá el número o escribí a *${config.supportEmail}*. Probá con otro o escribí *OMITIR*.`,
            `Oĩma ambue cuenta upe número reheve. Eha'ã ambue térã ehai *OMITIR*.`,
            `Já existe outra conta com esse número. Tente outro ou escreva *OMITIR*.`,
            `There's already an account with that number. Try another or type *OMITIR*.`
          ),
        };
      }

      // Verificación anti-spoofing: el número tiene que resolver a ESTE mismo lid.
      // Si el lookup no concluye (sesión @lid degradada), lo aceptamos igual.
      const lookup = await whatsappBot.lookupNumber(norm10).catch(() => null);
      const typedLid = (lookup?.lid || '').split('@')[0];
      if (lookup && lookup.exists !== false && typedLid && typedLid !== rawPhone) {
        return {
          replyText: tr(
            `😕 Ese número corresponde a otro WhatsApp, no al que me estás escribiendo. Tiene que ser este mismo. Probá de nuevo o escribí *OMITIR*.`,
            `😕 Upe número ambue WhatsApp-gua. Eha'ã jey térã ehai *OMITIR*.`,
            `😕 Esse número é de outro WhatsApp. Tente de novo ou escreva *OMITIR*.`,
            `😕 That number belongs to a different WhatsApp. Try again or type *OMITIR*.`
          ),
        };
      }

      await prisma.user.update({ where: { id: user.id }, data: { phoneNumber: norm10, whatsappJid: `${rawPhone}@lid` } });
      await updateState('STEP2_DOCUMENT', {});
      return {
        replyText:
          tr(
            `✅ *Número guardado: ${norm10}.* Con ese número y tu PIN vas a poder entrar a la web.\n\n`,
            `✅ *Número oñeñongatu: ${norm10}.*\n\n`,
            `✅ *Número salvo: ${norm10}.*\n\n`,
            `✅ *Number saved: ${norm10}.*\n\n`
          ) + step2Msg,
      };
    }

    // STEP 2: DOCUMENT UPLOAD & OCR
    if (state === 'STEP2_DOCUMENT') {
      // Se acumula entre varias fotos (frente + dorso) y entre foto + texto/audio:
      // nunca se pisa un dato bueno con uno vacío.
      const prev = getTempData();
      let extractedName = (prev.extractedName || '').trim();
      let extractedCi = (prev.extractedCi || '').trim();
      let ciPhotoUrl = (prev.ciPhotoUrl || '').trim();
      let extractedDob = (prev.extractedDob || '').trim();
      let extractedBirthPlace = (prev.extractedBirthPlace || '').trim();
      let extractedSex = (prev.extractedSex || '').trim();
      const keepBest = (cur: string, next?: string) => (next && next.trim() ? next.trim() : cur);

      if (msg.mediaBuffer) {
        const saved = await StorageService.saveFile('ci_documents', `ci_${user.id}_${Date.now()}.jpg`, msg.mediaBuffer);
        // El frente suele tener la foto/nombre; el dorso, más datos. Se guarda el primero como principal.
        ciPhotoUrl = ciPhotoUrl || saved.fileUrl;
        const ocrResult = await OcrAiService.processCiImage(msg.mediaBuffer, msg.mediaFilename || 'ci.jpg');
        extractedName = keepBest(extractedName, ocrResult.fullName);
        extractedCi = keepBest(extractedCi, (ocrResult.ciNumber || '').replace(/[^0-9]/g, ''));
        extractedDob = keepBest(extractedDob, ocrResult.dateOfBirth);
        extractedBirthPlace = keepBest(extractedBirthPlace, ocrResult.birthPlace);
        extractedSex = keepBest(extractedSex, ocrResult.sex);
      } else if (cleanText && (isSmallTalk(cleanText) || isAck(cleanText) || /^\s*(hola|buenas?|buen[oa]s?\s+(d[ií]as?|tardes?|noches?)|donde\s+.*quedamos|c[oó]mo\s+(va|est[aá]s)|segu[ií]|continuar|seguimos|retomar)\b/i.test(cleanText) || (/[?¿]/.test(cleanText) && cleanText.trim().split(/\s+/).length <= 8))) {
        // "hola" / "¿dónde quedamos?" / "seguí" estando en el paso de la cédula:
        // NO es un nombre → se re-pide la foto, sin guardar basura.
        await updateState('STEP2_DOCUMENT', { extractedName, extractedCi, ciPhotoUrl, extractedDob, extractedBirthPlace, extractedSex });
        return {
          replyText:
            T(`📸 *Paso 2/9 — seguimos acá.*\n` +
            `Necesito una *foto de tu Cédula* (frente y dorso). De ahí saco tu nombre y número.\n\n` +
            (extractedName ? `_Ya tengo: ${extractedName}${extractedCi ? ` · ${extractedCi}` : ''}._\n` : '') +
            `_Si preferís tipear: *Nombre y Apellido, N° de cédula*._`, `📸 *Passo 2/9 — continuamos aqui.*\n` +
            `Preciso de uma *foto do seu documento (RG/cédula)* (frente e verso). Dele tiro seu nome e número.\n\n` +
            (extractedName ? `_Já tenho: ${extractedName}${extractedCi ? ` · ${extractedCi}` : ''}._\n` : '') +
            `_Se preferir digitar: *Nome e Sobrenome, N° do documento*._`, `📸 *Step 2/9 — let's continue here.*\n` +
            `I need a *photo of your ID card* (front and back). I'll get your name and number from it.\n\n` +
            (extractedName ? `_I already have: ${extractedName}${extractedCi ? ` · ${extractedCi}` : ''}._\n` : '') +
            `_If you prefer to type: *First and Last Name, ID card No.*._`),
        };
      } else if (cleanText) {
        // Texto tecleado o transcripto de audio ("me llamo Carlos Benítez, cédula 3.500.200").
        // Primero la IA de Niro; si falla, el split simple por coma.
        const ai = await NiroService.extractFields(
          cleanText,
          'De este texto de una persona registrándose, extraé: fullName (nombre y apellidos completos, como los diría en una cédula) y ciNumber (número de cédula, SOLO dígitos, sin puntos).'
        );
        if (ai?.fullName) extractedName = keepBest(extractedName, String(ai.fullName));
        if (ai?.ciNumber) extractedCi = keepBest(extractedCi, String(ai.ciNumber).replace(/[^0-9]/g, ''));
        if (!extractedName || !extractedCi) {
          const parts = cleanText.split(/[,:;]/);
          const digitRun = (cleanText.match(/\d[\d.\s]{5,}\d/) || [])[0];
          if (parts.length >= 2 && parts[0].trim()) {
            extractedName = keepBest(extractedName, parts[0]);
            extractedCi = keepBest(extractedCi, parts.slice(1).join(' ').replace(/[^0-9]/g, ''));
          } else if (digitRun && !extractedCi) {
            // Número de cédula, solo o junto al nombre SIN coma ("Pedro Gómez
            // 1234567", "Me llamo Pedro Gómez y mi cédula es 1.234.567"): antes se
            // guardaba solo el número y el nombre se perdía.
            extractedCi = keepBest(extractedCi, digitRun.replace(/[^0-9]/g, ''));
            if (!extractedName) {
              const rest = cleanText
                .replace(digitRun, ' ')
                .replace(/\b(me llamo|mi nombre es|mi nombre|soy|mi c[eé]dula( de identidad)? es|mi c[eé]dula|c[eé]dula( n[°º.]?)?|ci( n[°º.]?)?|n[°º]|nro\.?|numero|número|meu nome [eé]|me chamo|my name is|id( number)?|rg|cpf|y|e|and)\b/gi, ' ')
                .replace(/[-–—#:,.]+/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
              if (rest && looksLikeFullName(rest)) extractedName = rest;
            }
          } else if (!extractedName && !ai?.fullName && !ai?.ciNumber && looksLikeFullName(cleanText)) {
            extractedName = cleanText.trim();
          } else if (!ai?.fullName && !ai?.ciNumber && !digitRun) {
            // Saludo / audio de charla / texto sin datos → NO se guarda como nombre.
            // Se le vuelve a pedir la foto de la cédula (no se toca el buffer).
            await updateState('STEP2_DOCUMENT', { extractedName, extractedCi, ciPhotoUrl, extractedDob, extractedBirthPlace, extractedSex });
            return {
              replyText:
                T(`📸 Para el *Paso 2* necesito una *foto de tu cédula* (frente y dorso). ` +
                `De ahí saco tu nombre y número automáticamente.\n\n` +
                `_Si preferís tipear: *Nombre y Apellido, Número de cédula* — ej: Carlos Benítez, 3500200_`, `📸 Para o *Passo 2* preciso de uma *foto do seu documento* (frente e verso). ` +
                `Dele tiro seu nome e número automaticamente.\n\n` +
                `_Se preferir digitar: *Nome e Sobrenome, Número do documento* — ex: Carlos Benítez, 3500200_`, `📸 For *Step 2* I need a *photo of your ID card* (front and back). ` +
                `I'll get your name and number from it automatically.\n\n` +
                `_If you prefer to type: *First and Last Name, ID card number* — e.g. Carlos Benítez, 3500200_`),
            };
          }
        }
      }

      // Todavía falta algo — guardá lo que haya y pedí solo lo que falta.
      if (!extractedName || !extractedCi) {
        await updateState('STEP2_DOCUMENT', { extractedName, extractedCi, ciPhotoUrl, extractedDob, extractedBirthPlace, extractedSex });
        const falta = T(!extractedName && !extractedCi ? 'tu nombre y tu número de cédula' : !extractedName ? 'tu nombre completo' : 'tu número de cédula', !extractedName && !extractedCi ? 'seu nome e o número do documento' : !extractedName ? 'seu nome completo' : 'o número do documento', !extractedName && !extractedCi ? 'your name and your ID card number' : !extractedName ? 'your full name' : 'your ID card number');
        return {
          replyText:
            (!msg.mediaBuffer
              ? T(`📝 Me falta ${falta}.\n\n` +
                (extractedName ? `✅ Tengo: *${extractedName}*\n` : '') +
                (extractedCi ? `✅ Tengo cédula: *${extractedCi}*\n` : '') +
                `\nEscribilo, o mandá una *foto de tu cédula* y lo saco de ahí.\n_Ej: Carlos Benítez, 3500200_`,
                `📝 Falta ${falta}.\n\n` +
                (extractedName ? `✅ Tenho: *${extractedName}*\n` : '') +
                (extractedCi ? `✅ Tenho o documento: *${extractedCi}*\n` : '') +
                `\nEscreva, ou envie uma *foto do seu documento* e eu tiro de lá.\n_Ex: Carlos Benítez, 3500200_`,
                `📝 I still need ${falta}.\n\n` +
                (extractedName ? `✅ I have: *${extractedName}*\n` : '') +
                (extractedCi ? `✅ I have ID card: *${extractedCi}*\n` : '') +
                `\nType it, or send a *photo of your ID card* and I'll read it.\n_E.g. Carlos Benítez, 3500200_`)
              : '') ||
            T(`😕 No pude leer bien ${falta} de la foto.\n\n` +
            (extractedName ? `✅ Tengo: *${extractedName}*\n` : '') +
            (extractedCi ? `✅ Tengo cédula: *${extractedCi}*\n` : '') +
            `\n📸 Mandá una *foto más nítida de tu cédula* (bien iluminada, sin reflejos, que se lea todo). De ahí sacamos todos tus datos.\n` +
            `_Si la cámara falla, podés escribir tu nombre y número de cédula._`, `😕 Não consegui ler bem ${falta} na foto.\n\n` +
            (extractedName ? `✅ Tenho: *${extractedName}*\n` : '') +
            (extractedCi ? `✅ Tenho o documento: *${extractedCi}*\n` : '') +
            `\n📸 Envie uma *foto mais nítida do seu documento* (bem iluminada, sem reflexos, dando para ler tudo). Dela tiramos todos os seus dados.\n` +
            `_Se a câmera falhar, você pode escrever seu nome e o número do documento._`, `😕 I couldn't clearly read ${falta} from the photo.\n\n` +
            (extractedName ? `✅ I have: *${extractedName}*\n` : '') +
            (extractedCi ? `✅ I have ID card: *${extractedCi}*\n` : '') +
            `\n📸 Send a *sharper photo of your ID card* (well lit, no glare, everything readable). We'll get all your details from it.\n` +
            `_If the camera fails, you can type your name and ID card number._`),
        };
      }

      await updateState('STEP2_CONFIRM_CI', {
        extractedName,
        extractedCi,
        ciPhotoUrl,
        extractedDob,
        extractedBirthPlace,
        extractedSex,
      });

      const extraLines = [
        extractedDob && T(`🎂 *Fecha de nacimiento:* ${extractedDob}`, `🎂 *Data de nascimento:* ${extractedDob}`, `🎂 *Date of birth:* ${extractedDob}`),
        extractedBirthPlace && T(`📍 *Lugar de nacimiento:* ${extractedBirthPlace}`, `📍 *Local de nascimento:* ${extractedBirthPlace}`, `📍 *Place of birth:* ${extractedBirthPlace}`),
        extractedSex && `⚧ *Sexo:* ${extractedSex}`,
      ].filter(Boolean).join('\n');

      return {
        replyText:
          T(`🔍 *Datos detectados automáticamente:*\n\n` +
          `👤 *Nombre:* ${extractedName}\n` +
          `🆔 *Cédula:* ${extractedCi}\n` +
          (extraLines ? `${extraLines}\n` : '') +
          `\n¿Son correctos?\n` +
          `*[1]* Sí, continuar ✅\n` +
          `*[2]* No — mandar otra foto de la cédula 📸`, `🔍 *Dados detectados automaticamente:*\n\n` +
          `👤 *Nome:* ${extractedName}\n` +
          `🆔 *Documento:* ${extractedCi}\n` +
          (extraLines ? `${extraLines}\n` : '') +
          `\nEstão corretos?\n` +
          `*[1]* Sim, continuar ✅\n` +
          `*[2]* Não — enviar outra foto do documento 📸`, `🔍 *Automatically detected details:*\n\n` +
          `👤 *Name:* ${extractedName}\n` +
          `🆔 *ID card:* ${extractedCi}\n` +
          (extraLines ? `${extraLines}\n` : '') +
          `\nAre they correct?\n` +
          `*[1]* Yes, continue ✅\n` +
          `*[2]* No — send another photo of the ID card 📸`),
      };
    }

    // STEP 2 CONFIRMATION
    if (state === 'STEP2_CONFIRM_CI') {
      const tempData = getTempData();

      // Llegó OTRA foto/archivo estando en la confirmación (el usuario manda una
      // cédula más nítida, o WhatsApp reentrega la anterior): se procesa como una
      // cédula nueva — NO se responde "no entendí". Volvemos a STEP2_DOCUMENT y que
      // el mismo mensaje lo maneje ese estado.
      if (msg.mediaBuffer) {
        await updateState('STEP2_DOCUMENT', {
          extractedName: '', extractedCi: '', extractedDob: '', extractedBirthPlace: '', extractedSex: '',
        });
        return BotStateMachine.handleMessage(msg);
      }

      // Mensaje vacío / sin texto útil (típico de una reentrega) → NO mostramos la
      // versión reducida "Confirmá tus datos", re-mostramos la MISMA tarjeta de
      // "Datos detectados automáticamente" y listo.
      if (!cleanText.trim()) {
        const extra = [
          tempData.extractedDob && T(`🎂 *Fecha de nacimiento:* ${tempData.extractedDob}`, `🎂 *Data de nascimento:* ${tempData.extractedDob}`, `🎂 *Date of birth:* ${tempData.extractedDob}`),
          tempData.extractedBirthPlace && T(`📍 *Lugar de nacimiento:* ${tempData.extractedBirthPlace}`, `📍 *Local de nascimento:* ${tempData.extractedBirthPlace}`, `📍 *Place of birth:* ${tempData.extractedBirthPlace}`),
          tempData.extractedSex && `⚧ *Sexo:* ${tempData.extractedSex}`,
        ].filter(Boolean).join('\n');
        return {
          replyText:
            T(`🔍 *Datos detectados automáticamente:*\n\n` +
            `👤 *Nombre:* ${tempData.extractedName || '—'}\n` +
            `🆔 *Cédula:* ${tempData.extractedCi || '—'}\n` +
            (extra ? `${extra}\n` : '') +
            `\n¿Son correctos?\n*[1]* Sí, continuar ✅\n*[2]* No — mandar otra foto de la cédula 📸`, `🔍 *Dados detectados automaticamente:*\n\n` +
            `👤 *Nome:* ${tempData.extractedName || '—'}\n` +
            `🆔 *Documento:* ${tempData.extractedCi || '—'}\n` +
            (extra ? `${extra}\n` : '') +
            `\nEstão corretos?\n*[1]* Sim, continuar ✅\n*[2]* Não — enviar outra foto do documento 📸`, `🔍 *Automatically detected details:*\n\n` +
            `👤 *Name:* ${tempData.extractedName || '—'}\n` +
            `🆔 *ID card:* ${tempData.extractedCi || '—'}\n` +
            (extra ? `${extra}\n` : '') +
            `\nAre they correct?\n*[1]* Yes, continue ✅\n*[2]* No — send another photo of the ID card 📸`),
        };
      }

      // "No / corregir" → se limpia el buffer y se pide OTRA FOTO de la cédula.
      // La foto trae todos los datos (nombre, Nº, fecha, lugar, sexo), así que no
      // se le hace volver a tipear nada.
      if (isNegative(cleanText)) {
        await updateState('STEP2_DOCUMENT', {
          extractedName: '',
          extractedCi: '',
          extractedDob: '',
          extractedBirthPlace: '',
          extractedSex: '',
        });
        return {
          replyText: tr(
            `📸 Ok, mandá de nuevo una *foto nítida de tu cédula* (frente y, si podés, dorso). De ahí leemos todos tus datos.`,
            `📸 Néi, emondo jey peteĩ *ta'anga potĩ nde cédula rehegua* (henondépe ha, ikatúramo, ijatukupépe). Upégui rolee opa nde mba'ekuaa.`, `📸 Ok, envie de novo uma *foto nítida do seu documento (RG/cédula)* (frente e, se puder, verso). Dela lemos todos os seus dados.`, `📸 Ok, send a *clear photo of your ID card* again (front and, if you can, back). We'll read all your details from it.`
          ),
        };
      }

      // Respuesta que no es un "sí" claro NI un "no" claro: NO se reinicia el paso
      // (eso era un loop infinito). Se re-muestra la MISMA tarjeta de datos.
      if (!isAffirmative(cleanText)) {
        const extra = [
          tempData.extractedDob && T(`🎂 *Fecha de nacimiento:* ${tempData.extractedDob}`, `🎂 *Data de nascimento:* ${tempData.extractedDob}`, `🎂 *Date of birth:* ${tempData.extractedDob}`),
          tempData.extractedBirthPlace && T(`📍 *Lugar de nacimiento:* ${tempData.extractedBirthPlace}`, `📍 *Local de nascimento:* ${tempData.extractedBirthPlace}`, `📍 *Place of birth:* ${tempData.extractedBirthPlace}`),
          tempData.extractedSex && `⚧ *Sexo:* ${tempData.extractedSex}`,
        ].filter(Boolean).join('\n');
        return {
          replyText:
            T(`🔍 *Datos detectados automáticamente:*\n\n` +
            `👤 *Nombre:* ${tempData.extractedName || '—'}\n` +
            `🆔 *Cédula:* ${tempData.extractedCi || '—'}\n` +
            (extra ? `${extra}\n` : '') +
            `\n¿Son correctos?\n*[1]* Sí, continuar ✅\n*[2]* No — mandar otra foto de la cédula 📸`, `🔍 *Dados detectados automaticamente:*\n\n` +
            `👤 *Nome:* ${tempData.extractedName || '—'}\n` +
            `🆔 *Documento:* ${tempData.extractedCi || '—'}\n` +
            (extra ? `${extra}\n` : '') +
            `\nEstão corretos?\n*[1]* Sim, continuar ✅\n*[2]* Não — enviar outra foto do documento 📸`, `🔍 *Automatically detected details:*\n\n` +
            `👤 *Name:* ${tempData.extractedName || '—'}\n` +
            `🆔 *ID card:* ${tempData.extractedCi || '—'}\n` +
            (extra ? `${extra}\n` : '') +
            `\nAre they correct?\n*[1]* Yes, continue ✅\n*[2]* No — send another photo of the ID card 📸`),
        };
      }

      await updateState('STEP3_CONTACT', {}, {
        fullName: tempData.extractedName,
        ciNumber: tempData.extractedCi,
        ciFrontUrl: tempData.ciPhotoUrl,
        dateOfBirth: tempData.extractedDob || undefined,
        birthPlace: tempData.extractedBirthPlace || undefined,
        sex: tempData.extractedSex || undefined,
      });

      return {
        replyText: tr(
          `✅ *Identidad registrada.*\n\n` +
            `🚨 *Paso 3/9 (Contacto de Emergencia):*\n` +
            `Escribí el nombre y teléfono de la persona a quien debemos avisar si te pasa algo.\n\n` +
            `_Ejemplo: María Pérez, 0981-123-456 (Madre)_`,
          `✅ *Nde identidad oñeguarda.*\n\n` +
            `🚨 *Paso 3/9 (Contacto de Emergencia):*\n` +
            `Ehai téra ha teléfono pe persóna romomarandúva'erãva oĩ ramo mba'e ndéve.\n\n` +
            `_Techapyrã: María Pérez, 0981-123-456 (Sy)_`,
          `✅ *Identidade registrada.*\n\n` +
            `🚨 *Passo 3/9 (Contato de Emergência):*\n` +
            `Escreva o nome e telefone da pessoa que devemos avisar se algo acontecer com você.\n\n` +
            `_Exemplo: Maria Pérez, 0981-123-456 (Mãe)_`,
          `✅ *Identity registered.*\n\n` +
            `🚨 *Step 3/9 (Emergency Contact):*\n` +
            `Type the name and phone of the person we should call if something happens to you.\n\n` +
            `_Example: Maria Perez, 0981-123-456 (Mother)_`
        ),
      };
    }

    // STEP 3: EMERGENCY CONTACT
    if (state === 'STEP3_CONTACT') {
      const parsedContact = parseContactLine(cleanText);
      // Sin teléfono NO se guarda — antes esto caía en el placeholder "0981000000"
      // en silencio, dejando un contacto de emergencia con un número inventado.
      if (!parsedContact.phone) {
        return {
          replyText: tr(
            `😕 No encontré un número de teléfono ahí. Escribí el *nombre y el teléfono completo* (con código de área) — ej: *María Pérez, 0981123456 (Madre)*.`,
            `😕 Ndaijuhúi teléfono. Ehai *réra ha teléfono* — techapyrã: *María Pérez, 0981123456 (Sy)*.`,
            `😕 Não encontrei um telefone aí. Escreva o *nome e telefone completo* — ex: *Maria Pérez, 0981123456 (Mãe)*.`,
            `😕 I couldn't find a phone number there. Type the *name and full phone number* — e.g. *Maria Perez, 0981123456 (Mother)*.`
          ),
        };
      }
      const contactName = parsedContact.name;
      const contactPhone = normContactPhone(parsedContact.phone, user.phoneNumber) as string;
      const relationship = parsedContact.relationship;

      // Save emergency contact to database
      await prisma.emergencyContact.create({
        data: {
          userId: user.id,
          fullName: contactName,
          phoneNumber: contactPhone,
          relationship,
          isPrimary: true,
        },
      });

      await updateState('STEP4_ADDRESS', { contactName, contactPhone });

      return {
        replyText: tr(
          `✅ *Contacto de emergencia guardado:* ${contactName} (${contactPhone})\n\n` +
            `🏠 *Paso 4/9 (Domicilio):*\n` +
            `Escribí tu dirección exacta (calle, número de casa, barrio y ciudad).\n\n` +
            `_Ejemplo: Avda. Mariscal López 1234, Barrio Villa Morra, Asunción_`,
          `✅ *Nde contacto de emergencia oñeguarda:* ${contactName} (${contactPhone})\n\n` +
            `🏠 *Paso 4/9 (Nde róga renda):*\n` +
            `Ehai nde dirección exacta (calle, tapỹi papapy, barrio ha táva).\n\n` +
            `_Techapyrã: Avda. Mariscal López 1234, Barrio Villa Morra, Paraguay_`,
          `✅ *Contato de emergência salvo:* ${contactName} (${contactPhone})\n\n` +
            `🏠 *Passo 4/9 (Endereço):*\n` +
            `Escreva seu endereço exato (rua, número, bairro e cidade).\n\n` +
            `_Exemplo: Av. Mariscal López 1234, Villa Morra, Assunção_`,
          `✅ *Emergency contact saved:* ${contactName} (${contactPhone})\n\n` +
            `🏠 *Step 4/9 (Address):*\n` +
            `Type your exact address (street, house number, neighborhood and city).\n\n` +
            `_Example: Mariscal López Ave 1234, Villa Morra, Asunción_`
        ),
      };
    }

    // STEP 4: ADDRESS
    if (state === 'STEP4_ADDRESS') {
      // Antes se guardaba CUALQUIER cosa como domicilio: una pregunta ("¿para
      // qué necesitan mi dirección?"), un saludo o un mensaje vacío.
      const addrWords = cleanText.trim().split(/\s+/).filter(Boolean).length;
      const looksLikeQuestion = /[?¿]/.test(cleanText) && addrWords <= 10;
      if (cleanText.trim().length < 5 || isSmallTalk(cleanText) || isAck(cleanText) || looksLikeQuestion) {
        return {
          replyText: tr(
            `🏠 Necesito tu *domicilio* para la ficha de emergencia (así los rescatistas saben dónde vivís).\n\nEscribí la dirección: calle, número, barrio y ciudad.\n_Ejemplo: Avda. Mariscal López 1234, Villa Morra, Asunción_`,
            `🏠 Aikotevẽ nde *róga renda* emergencia-pe g̃uarã.\n\nEhai: calle, papapy, barrio ha táva.\n_Techapyrã: Avda. Mariscal López 1234, Villa Morra, Asunción_`,
            `🏠 Preciso do seu *endereço* para a ficha de emergência (assim o socorro sabe onde você mora).\n\nEscreva: rua, número, bairro e cidade.\n_Exemplo: Av. Mariscal López 1234, Villa Morra, Assunção_`,
            `🏠 I need your *address* for the emergency card (so responders know where you live).\n\nType: street, number, neighborhood and city.\n_Example: Mariscal López Ave 1234, Villa Morra, Asunción_`
          ),
        };
      }
      await updateState('STEP5_EMAIL', { address: cleanText }, { address: cleanText });

      return {
        replyText: tr(
          `✅ *Domicilio registrado.*\n\n` +
            `📧 *Paso 5/9 (Correo Electrónico):*\n` +
            `Escribí tu correo electrónico para enviarte facturas, comprobantes y tu respaldo histórico.\n_Si no tenés, escribí *OMITIR*._\n\n` +
            `_Ejemplo: usuario@correo.com_`,
          `✅ *Nde róga renda oñeguarda.*\n\n` +
            `📧 *Paso 5/9 (Correo Electrónico):*\n` +
            `Ehai nde correo electrónico romondo hagua ndéve factura, comprobante ha nde respaldo.\n\n` +
            `_Techapyrã: puruhára@correo.com_`,
          `✅ *Endereço registrado.*\n\n` +
            `📧 *Passo 5/9 (E-mail):*\n` +
            `Informe seu e-mail para enviarmos faturas, comprovantes e seu backup histórico.\n_Se não tiver, escreva *OMITIR*._\n\n` +
            `_Exemplo: usuario@email.com_`,
          `✅ *Address registered.*\n\n` +
            `📧 *Step 5/9 (Email):*\n` +
            `Enter your email so we can send invoices, receipts and your historical backup.\n_If you don't have one, type *SKIP*._\n\n` +
            `_Example: user@email.com_`
        ),
      };
    }

    // STEP 5: EMAIL
    if (state === 'STEP5_EMAIL') {
      // Antes se guardaba cualquier texto como correo ("buenas tardes", "no
      // tengo correo"…). Ahora: correo válido, u OMITIR / "no tengo" → sin correo.
      const emailMatch = cleanText.trim().match(/[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[a-z]{2,}/i);
      const skipEmail = /^(omitir|saltar|no tengo|no tengo correo|no tengo email|sin correo|sin email|ninguno|no|skip|none|no email|i don'?t have|pular|nao tenho|nao tenho email|sem email)$/.test(norm(cleanText));
      if (!emailMatch && !skipEmail) {
        return {
          replyText: tr(
            `📧 Eso no parece un correo. Escribilo así: *nombre@correo.com*\n\n_Si no tenés correo, escribí *OMITIR*._`,
            `📧 Upéva ndaha'éi correo. Ehai péicha: *téra@correo.com*\n\n_Ndereguerekói correo ramo, ehai *OMITIR*._`,
            `📧 Isso não parece um e-mail. Escreva assim: *nome@email.com*\n\n_Se você não tem e-mail, escreva *OMITIR*._`,
            `📧 That doesn't look like an email. Type it like: *name@email.com*\n\n_If you don't have one, type *SKIP*._`
          ),
        };
      }
      const email = emailMatch ? emailMatch[0].toLowerCase() : null;
      const emailShown = email || tr('(sin correo)', '(correo ỹre)', '(sem e-mail)', '(no email)');

      const opts = await getConditionOptions();
      const noneIdx = opts.length + 1;
      const otrosIdx = noneIdx + 1;
      const condLabel = (o: CondOpt) => (lang === 'pt' ? COND_PT[o.code] : lang === 'en' ? COND_EN[o.code] : undefined) || o.labelEs;
      const listEs = T(opts.map((o, i) => `*[${i + 1}]* ${condLabel(o)}`).join('\n') + `\n*[${noneIdx}]* Ninguna condición\n*(${otrosIdx})* Otros`, opts.map((o, i) => `*[${i + 1}]* ${condLabel(o)}`).join('\n') + `\n*[${noneIdx}]* Nenhuma condição\n*(${otrosIdx})* Outros`, opts.map((o, i) => `*[${i + 1}]* ${condLabel(o)}`).join('\n') + `\n*[${noneIdx}]* None\n*(${otrosIdx})* Other`);
      const listGn = opts.map((o, i) => `*[${i + 1}]* ${o.labelGn}`).join('\n') + `\n*[${noneIdx}]* Mba'eve\n*(${otrosIdx})* Ambue`;

      await updateState(
        'STEP6_CONDITIONS',
        { email, condLabels: opts.map((o) => o.labelEs), condNoneIdx: noneIdx, condOtrosIdx: otrosIdx },
        { email }
      );

      return {
        replyText: tr(
          `✅ *Correo registrado:* ${emailShown}\n\n` +
            `🩺 *Paso 6/9 (Datos Médicos Críticos de Emergencia):*\n` +
            `Elegí tus condiciones médicas preexistentes respondiendo con los números separados por coma:\n\n` +
            `${listEs}\n\n` +
            `_Después escribí también tus alergias severas (ej: "1, 3 - Alergia a Penicilina e Ibuprofeno")_`,
          `✅ *Nde correo oñeguarda:* ${emailShown}\n\n` +
            `🩺 *Paso 6/9 (Nde mba'asy oĩva - Emergencia):*\n` +
            `Eiporavo mba'asy reguerekóva, embohovái umi papapy coma rupive:\n\n` +
            `${listGn}\n\n` +
            `_Upéi ehai avei mba'épa nde alergia hatãva (techapyrã: "1, 3 - Alergia Penicilina ha Ibuprofeno")_`,
          `✅ *E-mail registrado:* ${emailShown}\n\n` +
            `🩺 *Passo 6/9 (Dados Médicos Críticos de Emergência):*\n` +
            `Selecione suas condições médicas preexistentes respondendo com os números separados por vírgula:\n\n` +
            `${listEs}\n\n` +
            `_Depois escreva também suas alergias graves (ex: "1, 3 - Alergia a Penicilina e Ibuprofeno")_`,
          `✅ *Email registered:* ${emailShown}\n\n` +
            `🩺 *Step 6/9 (Critical Emergency Medical Data):*\n` +
            `Select your pre-existing medical conditions by replying with the numbers separated by commas:\n\n` +
            `${listEs}\n\n` +
            `_Then also type your severe allergies (e.g. "1, 3 - Allergy to Penicillin and Ibuprofen")_`
        ),
      };
    }

    // Cierra el Paso 6 (condiciones + alergias) y pasa al Paso 7 (grupo sanguíneo).
    // Reusado por STEP6_CONDITIONS (camino directo) y STEP6_OTHER_TEXT (cuando
    // eligió "Otros" y hace falta un mensaje más para el texto libre).
    const finishConditionsStep = async (selectedConditions: string[], allergies: string) => {
      await updateState('STEP6B_BLOOD', { selectedConditions, allergies }, {
        emergencyConditions: JSON.stringify(selectedConditions),
        severeAllergies: allergies,
        contraindicatedMeds: allergies.toLowerCase().includes('penicilina') ? 'Penicilina, Betalactámicos' : 'Ninguno declarado',
      });
      return {
        replyText: tr(
          `✅ *Condiciones médicas y alergias registradas.*\n\n` +
            `🩸 *Paso 7/9 (Grupo Sanguíneo / RH):*\n` +
            `Elegí tu grupo:\n*[1]* O+\n*[2]* O−\n*[3]* A+\n*[4]* A−\n*[5]* B+\n*[6]* B−\n*[7]* AB+\n*[8]* AB−\n*[9]* No lo sé`,
          `✅ *Nde mba'asy ha alergia oñeguarda.*\n\n` +
            `🩸 *Paso 7/9 (Nde ruguy grupo / RH):*\n` +
            `Eiporavo:\n*[1]* O+\n*[2]* O−\n*[3]* A+\n*[4]* A−\n*[5]* B+\n*[6]* B−\n*[7]* AB+\n*[8]* AB−\n*[9]* Ndaikuaái`,
          `✅ *Condições e alergias registradas.*\n\n` +
            `🩸 *Passo 7/9 (Tipo Sanguíneo / RH):*\n` +
            `Escolha:\n*[1]* O+\n*[2]* O−\n*[3]* A+\n*[4]* A−\n*[5]* B+\n*[6]* B−\n*[7]* AB+\n*[8]* AB−\n*[9]* Não sei`,
          `✅ *Conditions and allergies saved.*\n\n` +
            `🩸 *Step 7/9 (Blood Type / RH):*\n` +
            `Choose:\n*[1]* O+\n*[2]* O−\n*[3]* A+\n*[4]* A−\n*[5]* B+\n*[6]* B−\n*[7]* AB+\n*[8]* AB−\n*[9]* I don't know`
        ),
      };
    };

    // Paso 6b: eligió "Otros" y no vino texto en el mismo mensaje → un mensaje
    // más pidiendo la descripción, y recién ahí se cierra el paso.
    if (state === 'STEP6_OTHER_TEXT') {
      const desc = cleanText.trim();
      if (desc.length < 2) {
        return {
          replyText: tr(
            `✏️ Contame en pocas palabras cuál es tu otra condición médica:`,
            `✏️ Ehai mbovymi nde mba'asy ambue:`,
            `✏️ Me conte em poucas palavras qual é sua outra condição médica:`,
            `✏️ Tell me in a few words what your other medical condition is:`
          ),
        };
      }
      const tmp6b = getTempData();
      const selectedConditions: string[] = Array.isArray(tmp6b.selectedConditions) ? tmp6b.selectedConditions : [];
      selectedConditions.push(`Otros: ${desc.slice(0, 80)}`);
      return finishConditionsStep(selectedConditions, tmp6b.allergies || 'Ninguna declarada');
    }

    // STEP 6: MEDICAL CONDITIONS & ALLERGIES
    if (state === 'STEP6_CONDITIONS') {
      const tmp6 = getTempData();
      const condLabels: string[] = Array.isArray(tmp6.condLabels) && tmp6.condLabels.length
        ? tmp6.condLabels
        : DEFAULT_CONDITIONS.map((o) => o.labelEs);
      const noneIdx: number = tmp6.condNoneIdx || condLabels.length + 1;
      const otrosIdx: number = tmp6.condOtrosIdx || noneIdx + 1;

      const picked = (cleanText.match(/\d+/g) || []).map(Number);
      const selectedConditions: string[] = [];
      for (const n of picked) {
        if (n >= 1 && n <= condLabels.length && !selectedConditions.includes(condLabels[n - 1])) {
          selectedConditions.push(condLabels[n - 1]);
        }
      }
      // Si marcó "Ninguna", se ignoran las demás.
      if (picked.includes(noneIdx)) selectedConditions.length = 0;
      const pickedOtros = picked.includes(otrosIdx);

      // Extract allergy text (lo que no son números / separadores de la selección)
      let allergies = cleanText.replace(/[0-9,;\-]/g, ' ').replace(/\s+/g, ' ').trim();

      // Hace falta una respuesta EXPLÍCITA: un número válido, "Otros", o "ninguna". Sin
      // eso NO se avanza (antes cualquier texto — o una reentrega de WhatsApp — saltaba el paso).
      const saidNone = picked.includes(noneIdx) || /\b(ningun[ao]|nada|no\s+tengo|sin\s+condicion|no)\b/i.test(norm(cleanText));
      const pickedValid = selectedConditions.length > 0 || pickedOtros;
      if (!pickedValid && !saidNone) {
        return {
          replyText: tr(
            `🩺 Respondé con los *números* de tus condiciones separados por coma (ej: *1, 3*), *${otrosIdx}* si tenés otra, o *${noneIdx}* si no tenés ninguna.\n_Podés agregar tus alergias después de los números._`,
            `🩺 Embohovái umi *papapy* nde mba'asýgui, coma rupive (techapyrã: *1, 3*), térã *${noneIdx}* ndaipóri ramo.`,
            `🩺 Responda com os *números* das suas condições separados por vírgula (ex: *1, 3*), *${otrosIdx}* se tem outra, ou *${noneIdx}* se nenhuma.`,
            `🩺 Reply with the *numbers* of your conditions separated by commas (e.g. *1, 3*), *${otrosIdx}* for another one, or *${noneIdx}* if none.`
          ),
        };
      }
      if (!allergies || (saidNone && !pickedValid)) allergies = 'Ninguna declarada';

      // "Otros" elegido: el texto libre de este mismo mensaje (si vino) describe la
      // condición, no una alergia. Sin texto → se pregunta aparte (STEP6_OTHER_TEXT).
      if (pickedOtros) {
        const otherDesc = allergies !== 'Ninguna declarada' ? allergies : '';
        if (!otherDesc) {
          await updateState('STEP6_OTHER_TEXT', { selectedConditions, allergies: 'Ninguna declarada' });
          return {
            replyText: tr(
              `✏️ Contame en pocas palabras cuál es tu otra condición médica:`,
              `✏️ Ehai mbovymi nde mba'asy ambue:`,
              `✏️ Me conte em poucas palavras qual é sua outra condição médica:`,
              `✏️ Tell me in a few words what your other medical condition is:`
            ),
          };
        }
        selectedConditions.push(`Otros: ${otherDesc.slice(0, 80)}`);
        allergies = 'Ninguna declarada';
      }

      return finishConditionsStep(selectedConditions, allergies);
    }

    // STEP 6B: BLOOD TYPE / RH
    if (state === 'STEP6B_BLOOD') {
      const RH = ['O+', 'O-', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-'];
      // OJO: NO usar norm() acá — borra los signos del final y "AB-" quedaba
      // guardado como "AB+" (grupo sanguíneo equivocado en la ficha de emergencia).
      const t = cleanText
        .toUpperCase()
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[−–—]/g, '-')
        .replace(/\bRH\b|FACTOR|GRUPO|TIPO|SANGUINEO|SOY|MI|ES|[\s.:]/g, '')
        .replace(/^0(?=[+-]|POS|NEG|$)/, 'O');
      let bloodType: string | null = null;
      const n = /^\d+$/.test(cleanText.trim()) ? parseInt(cleanText.trim(), 10) : NaN;
      const dontKnow = /^(no se|no lo se|ni idea|nose|nao sei|nao lo sei|i don'?t know|dont know|unknown|ndaikuaai)$/.test(norm(cleanText));
      if (n >= 1 && n <= 8) bloodType = RH[n - 1];
      else if (n === 9 || dontKnow) bloodType = null;
      else {
        const m = t.match(/^(AB|A|B|O)(\+|-|POS|NEG|POSITIVO|NEGATIVO|POSITIVE|NEGATIVE)?$/);
        if (m) {
          const sign = /(-|NEG)/.test(m[2] || '') ? '-' : '+';
          bloodType = `${m[1]}${sign}`;
        }
      }
      if (!bloodType && n !== 9 && !dontKnow) {
        return {
          replyText: tr(
            `Elegí un número del *1 al 9* para tu grupo sanguíneo (9 = no lo sé).`,
            `Eiporavo peteĩ papapy *1 guive 9 peve* (9 = ndaikuaái).`,
            `Escolha um número de *1 a 9* para o tipo sanguíneo (9 = não sei).`,
            `Pick a number from *1 to 9* for your blood type (9 = I don't know).`
          ),
        };
      }

      await updateState('STEP7_PIN', { bloodType }, { bloodType: bloodType || undefined });
      return {
        replyText: tr(
          `✅ *Grupo sanguíneo:* ${bloodType || 'sin especificar'}\n\n` +
            `🔐 *Paso 8/9 (PIN de Seguridad Zero-Knowledge):*\n` +
            `Creá un *PIN secreto de 4 dígitos* (Ej: 8492).\n\n` +
            `🛡️ *Importante:* este PIN es tu llave privada. Nadie —ni los administradores— puede ver tus estudios sin él.`,
          `✅ *Nde ruguy grupo:* ${bloodType || "ndaikuaái"}\n\n` +
            `🔐 *Paso 8/9 (PIN Seguridad Zero-Knowledge):*\n` +
            `Emoheñói peteĩ *PIN ñemi 4 papapýgui* (Techapyrã: 8492).\n\n` +
            `🛡️ *Iñimportánteva:* ko PIN ha'e nde llave privada.`,
          `✅ *Tipo sanguíneo:* ${bloodType || 'não especificado'}\n\n` +
            `🔐 *Passo 8/9 (PIN de Segurança Zero-Knowledge):*\n` +
            `Crie um *PIN secreto de 4 dígitos* (Ex: 8492).\n\n` +
            `🛡️ *Importante:* este PIN é sua chave privada. Ninguém — nem os administradores — vê seus exames sem ele.`,
          `✅ *Blood type:* ${bloodType || 'not specified'}\n\n` +
            `🔐 *Step 8/9 (Zero-Knowledge Security PIN):*\n` +
            `Create a *secret 4-digit PIN* (e.g. 8492).\n\n` +
            `🛡️ *Important:* this PIN is your private key. Nobody — not even admins — can see your studies without it.`
        ),
      };
    }

    // STEP 7: SECURITY PIN (ZERO KNOWLEDGE DERIVATION)
    // RESET DE PIN (lo activa un admin desde el panel). Solo captura un PIN nuevo, reinicia
    // la bóveda cifrada y devuelve al usuario a su menú — sin volver a pedir pago ni cambiar estado.
    if (state === 'RESET_PIN') {
      const m = cleanText.match(/\b\d{4}\b/);
      if (!m) {
        return { replyText: T(`🔒 *Restablecé tu PIN de Bio-Pass.*\n\nIngresá un *PIN nuevo de 4 dígitos* (Ej: 1234):`, `🔒 *Redefina seu PIN do Bio-Pass.*\n\nDigite um *PIN novo de 4 dígitos* (Ex: 1234):`, `🔒 *Reset your Bio-Pass PIN.*\n\nEnter a *new 4-digit PIN* (e.g. 1234):`) };
      }
      const pin = m[0];
      const salt = ZeroKnowledgeSecurity.generateSalt(16);
      const pinHash = await ZeroKnowledgeSecurity.hashPin(pin);
      const blob = ZeroKnowledgeSecurity.encryptWithPin(
        { fullName: user.fullName, pinResetAt: new Date().toISOString(), consultationHistory: [] },
        pin,
        salt
      );
      await prisma.user.update({
        where: { id: user.id },
        data: {
          pinHash,
          encryptionSalt: salt,
          encryptedMedicalBlob: blob,
          webVaultInitialized: false,
          failedPinAttempts: 0,
          pinLockedUntil: null,
          onboardingState: user.status === 'ACTIVE' ? 'ACTIVE_MEMBER' : 'STEP8_PAYMENT',
        },
      });
      return {
        replyText:
          T(`✅ *PIN actualizado.*\n\n` +
          `Tu nuevo PIN de 4 dígitos ya quedó activo. Usalo para entrar a la web y para desbloquear tu ficha médica.\n\n` +
          `_Escribí *MENU* para ver tus opciones._`, `✅ *PIN atualizado.*\n\n` +
          `Seu novo PIN de 4 dígitos já está ativo. Use-o para entrar na web e para desbloquear sua ficha médica.\n\n` +
          `_Escreva *MENU* para ver suas opções._`, `✅ *PIN updated.*\n\n` +
          `Your new 4-digit PIN is now active. Use it to log in on the web and to unlock your medical record.\n\n` +
          `_Type *MENU* to see your options._`),
      };
    }

    if (state === 'STEP7_PIN') {
      // Solo el PIN: antes CUALQUIER número de 4 cifras de una frase ("el año
      // 2024 nací") quedaba como PIN. Se aceptan "1234", "1 2 3 4" o "mi pin es 1234".
      const pinOnly = norm(cleanText)
        .replace(/\b(mi|meu|my|pin|es|e|is|el|o|seria|será|sera|quiero|quero|want)\b/g, '')
        .replace(/[\s.\-]/g, '');
      const pinMatch = /^\d{4}$/.test(pinOnly) ? [pinOnly] : null;
      if (!pinMatch) {
        return {
          replyText: tr(
            `⚠️ *El PIN debe tener exactamente 4 números.* Ingresá tu PIN de 4 dígitos (Ej: 1234):`,
            `⚠️ *PIN oguerekova'erã 4 papapy.* Ehai nde PIN 4 papapýgui (Techapyrã: 1234):`, `⚠️ *O PIN deve ter exatamente 4 números.* Digite seu PIN de 4 dígitos (Ex: 1234):`, `⚠️ *The PIN must be exactly 4 numbers.* Enter your 4-digit PIN (e.g. 1234):`
          ),
        };
      }

      const pin = pinMatch[0];
      const salt = ZeroKnowledgeSecurity.generateSalt(16);
      const pinHash = await ZeroKnowledgeSecurity.hashPin(pin);

      // Create initial encrypted medical payload
      const initialEncryptedBlob = ZeroKnowledgeSecurity.encryptWithPin(
        {
          fullName: user.fullName,
          createdViaBot: true,
          initialRegistrationDate: new Date().toISOString(),
          consultationHistory: [],
        },
        pin,
        salt
      );

      // Recovery Key de 16 — se muestra UNA vez. Guardamos: hash (verificación) y el
      // "envelope" del PIN cifrado con la clave, partido en 2 filas RecoveryShard.
      const recoveryKey = ZeroKnowledgeSecurity.generateRecoveryKey();
      const recoveryKeyHash = await ZeroKnowledgeSecurity.hashPin(
        ZeroKnowledgeSecurity.normalizeRecoveryKey(recoveryKey)
      );
      const sealed = ZeroKnowledgeSecurity.sealWithRecoveryKey(pin, recoveryKey, salt);
      const mid = Math.ceil(sealed.length / 2);

      await updateState('STEP7B_RECOVERY', { pinSet: true }, {
        pinHash,
        encryptionSalt: salt,
        encryptedMedicalBlob: initialEncryptedBlob,
        recoveryKeyHash,
      });
      await prisma.recoveryShard.deleteMany({ where: { userId: user.id } });
      await prisma.recoveryShard.createMany({
        data: [
          { userId: user.id, shardIndex: 0, shardData: sealed.slice(0, mid) },
          { userId: user.id, shardIndex: 1, shardData: sealed.slice(mid) },
        ],
      });

      return {
        replyText: tr(
          `🔒 *¡PIN cifrado con éxito!*\n\n` +
            `🗝️ *Paso 8B — Clave de Recuperación (MUY IMPORTANTE)*\n` +
            `Si algún día olvidás tu PIN, esta es la ÚNICA forma de recuperarlo:\n\n` +
            `\`${recoveryKey}\`\n\n` +
            `Anotala en un lugar seguro (papel, gestor de contraseñas). *No la guardes solo en este chat.*\n` +
            `Nadie de Bio-Pass puede verla ni regenerarla.\n\n` +
            `Cuando la tengas guardada, respondé *YA GUARDÉ MI CLAVE*.`,
          `🔒 *Nde PIN oñecifra porã!*\n\n` +
            `🗝️ *Paso 8B — Clave de Recuperación (TUICHA IMPORTANTE)*\n` +
            `Nde resaráiramo nde PIN, kóva ha'e pe único forma rerecupera hag̃ua:\n\n` +
            `\`${recoveryKey}\`\n\n` +
            `Ehai peteĩ hendápe segúrova. *Ani reñongatu ko chat-pe año.*\n\n` +
            `Reñongatu rire, embohovái *YA GUARDÉ MI CLAVE*.`,
          `🔒 *PIN criptografado com sucesso!*\n\n` +
            `🗝️ *Passo 8B — Chave de Recuperação (MUITO IMPORTANTE)*\n` +
            `Se um dia esquecer seu PIN, esta é a ÚNICA forma de recuperá-lo:\n\n` +
            `\`${recoveryKey}\`\n\n` +
            `Anote em local seguro (papel, gerenciador de senhas). *Não guarde só neste chat.*\n` +
            `Ninguém do Bio-Pass pode vê-la ou gerá-la de novo.\n\n` +
            `Quando tiver guardado, responda *JÁ GUARDEI MINHA CHAVE*.`,
          `🔒 *PIN encrypted successfully!*\n\n` +
            `🗝️ *Step 8B — Recovery Key (VERY IMPORTANT)*\n` +
            `If you ever forget your PIN, this is the ONLY way to recover it:\n\n` +
            `\`${recoveryKey}\`\n\n` +
            `Write it somewhere safe (paper, password manager). *Don't keep it only in this chat.*\n` +
            `Nobody at Bio-Pass can see it or regenerate it.\n\n` +
            `Once saved, reply *I SAVED MY KEY*.`
        ),
      };
    }

    // Menú de planes: Paraguay en guaraníes; Brasil en reales (Pix) para quien elige portugués;
    // resto de Sudamérica y EE.UU. en dólares. El [3]/[4] se cobra según el idioma elegido:
    // portugués → Brasil (BRL/Pix), cualquier otro → USA (USD/PayPal-Zelle).
    const planMenu = async (): Promise<string> => {
      const pr = await PaymentService.getPlanPrices();
      const isBrasil = lang === 'pt';
      const intlTitle = isBrasil
        ? tr('Brasil', 'Brasil', 'Brasil', 'Brazil')
        : tr('Resto de Sudamérica y EE.UU.', 'Sudamérica ha EE.UU.', 'Resto da América do Sul e EUA', 'Rest of South America and USA');
      const intlMonthly = isBrasil ? fmtBrl(pr.BR.MONTHLY) : fmtUsd(pr.USA.MONTHLY);
      const intlAnnual = isBrasil ? fmtBrl(pr.BR.ANNUAL) : fmtUsd(pr.USA.ANNUAL);
      return (
        `🇵🇾 *Paraguay:*\n` +
        `*[1]* ${tr('Plan Mensual', 'Plan Mensual', 'Plano Mensal', 'Monthly Plan')} — ${fmtGs(pr.PY.MONTHLY)}\n` +
        `*[2]* ${tr('Plan Anual', 'Plan Anual', 'Plano Anual', 'Annual Plan')} — ${fmtGs(pr.PY.ANNUAL)} ${tr('(12 meses, pagás 10)', '(12 meses)', '(12 meses, paga 10)', '(12 months, pay 10)')}\n\n` +
        `${isBrasil ? '🇧🇷' : '🌎'} *${intlTitle}:*\n` +
        `*[3]* ${tr('Plan Mensual', 'Plan Mensual', 'Plano Mensal', 'Monthly Plan')} — ${intlMonthly}${isBrasil ? ' (Pix)' : ''}\n` +
        `*[4]* ${tr('Plan Anual', 'Plan Anual', 'Plano Anual', 'Annual Plan')} — ${intlAnnual} ${tr('(12 meses)', '(12 meses)', '(12 meses)', '(12 months)')}\n\n`
      );
    };

    // STEP 7B: RECOVERY KEY CONFIRMATION
    if (state === 'STEP7B_RECOVERY') {
      const t = norm(cleanText);
      const saved = /\b(ya guarde|guarde mi clave|guardada|listo|ok|hecho|ja guardei|guardei|i saved|saved|done)\b/.test(t);
      if (!saved) {
        return {
          replyText: tr(
            `Respondé *YA GUARDÉ MI CLAVE* cuando hayas anotado tu Clave de Recuperación en un lugar seguro.`,
            `Embohovái *YA GUARDÉ MI CLAVE* rehai rire nde Clave de Recuperación peteĩ hendápe segúrova.`,
            `Responda *JÁ GUARDEI MINHA CHAVE* quando tiver anotado sua Chave de Recuperação em local seguro.`,
            `Reply *I SAVED MY KEY* once you've written your Recovery Key somewhere safe.`
          ),
        };
      }

      // Promo de lanzamiento: activación GRATIS (sin pedir pago) hasta la fecha de corte.
      if (await PaymentService.freePromoActive()) {
        const promoCountry: 'PARAGUAY' | 'BRASIL' | 'USA' = lang === 'pt' ? 'BRASIL' : lang === 'en' ? 'USA' : 'PARAGUAY';
        const { welcomeText } = await PaymentService.activateFreePromo(user.id, promoCountry, lang);
        await updateState('ACTIVE_MEMBER', {});
        return { replyText: welcomeText };
      }

      const menu = await planMenu();

      await updateState('STEP8_PAYMENT', {});
      return {
        replyText: tr(
          `✅ *Clave de recuperación confirmada.*\n\n` +
            `💳 *Paso 9/9 (Activación y Pago):*\n` +
            `Elegí tu país y plan para activar tu Bio-Pass y generar tu QR de rescate:\n\n` +
            menu +
            `_Respondé 1, 2, 3 o 4 y te paso los datos para pagar._`,
          `✅ *Clave de recuperación oñeñemoneĩ.*\n\n` +
            `💳 *Paso 9/9 (Activación ha Pago):*\n` +
            `Eiporavo nde tetã ha plan:\n\n` +
            menu +
            `_Embohovái 1, 2, 3 térã 4._`,
          `✅ *Chave de recuperação confirmada.*\n\n` +
            `💳 *Passo 9/9 (Ativação e Pagamento):*\n` +
            `Escolha seu país e plano para ativar seu Bio-Pass e gerar seu QR:\n\n` +
            menu +
            `_Responda 1, 2, 3 ou 4 para receber os dados de pagamento._`,
          `✅ *Recovery key confirmed.*\n\n` +
            `💳 *Step 9/9 (Activation & Payment):*\n` +
            `Choose your country and plan to activate your Bio-Pass and generate your rescue QR:\n\n` +
            menu +
            `_Reply 1, 2, 3 or 4 to get the payment details._`
        ),
      };
    }

    // STEP 8: PAYMENT PLAN SELECTION & ORDER GENERATION
    if (state === 'STEP8_PAYMENT') {
      // Promo de lanzamiento activa: no se cobra, se activa gratis (cubre a quien quedó
      // parado en este paso antes de que empezara la promo).
      if (await PaymentService.freePromoActive()) {
        const promoCountry: 'PARAGUAY' | 'BRASIL' | 'USA' = lang === 'pt' ? 'BRASIL' : lang === 'en' ? 'USA' : 'PARAGUAY';
        const { welcomeText } = await PaymentService.activateFreePromo(user.id, promoCountry, lang);
        await updateState('ACTIVE_MEMBER', {});
        return { replyText: welcomeText };
      }
      // Comprobante mandado antes de elegir plan: no hay orden todavía.
      const pick = cleanText.replace(/[^0-9]/g, '');
      if (!/^[1-6]$/.test(pick) || cleanText.length > 3) {
        return {
          replyText: tr(
            `💳 *Elegí tu país y plan para activar tu Bio-Pass:*\n\n` + (await planMenu()) + `_Respondé 1, 2, 3 o 4._`,
            `💳 *Eiporavo nde tetã ha plan:*\n\n` + (await planMenu()) + `_Embohovái 1, 2, 3 térã 4._`,
            `💳 *Escolha seu país e plano para ativar seu Bio-Pass:*\n\n` + (await planMenu()) + `_Responda 1, 2, 3 ou 4._`,
            `💳 *Choose your country and plan to activate your Bio-Pass:*\n\n` + (await planMenu()) + `_Reply 1, 2, 3 or 4._`
          ),
        };
      }
      // [1][2] Paraguay · [3][4] internacional en dólares ([5][6] = numeración vieja de EE.UU.).
      const intl: 'BRASIL' | 'USA' = lang === 'pt' ? 'BRASIL' : 'USA';
      const country: 'PARAGUAY' | 'BRASIL' | 'USA' = pick === '1' || pick === '2' ? 'PARAGUAY' : intl;
      const plan: 'MONTHLY' | 'ANNUAL' = pick === '1' || pick === '3' || pick === '5' ? 'MONTHLY' : 'ANNUAL';

      const order = await PaymentService.createPaymentOrder({
        userId: user.id,
        plan,
        country,
      });

      await updateState('AWAITING_PAYMENT_CONFIRMATION', { orderId: order.orderId });

      const planName =
        plan === 'ANNUAL'
          ? tr('Plan Anual (12 meses)', 'Plan Anual', 'Plano Anual (12 meses)', 'Annual Plan (12 months)')
          : tr('Plan Mensual', 'Plan Mensual', 'Plano Mensal', 'Monthly Plan');
      return {
        replyText:
          `💳 *${tr('ORDEN DE PAGO GENERADA', 'ORDEN DE PAGO', 'ORDEM DE PAGAMENTO GERADA', 'PAYMENT ORDER CREATED')}*\n` +
          `📦 ${planName}\n🔢 ${tr('Referencia', 'Referencia', 'Referência', 'Reference')}: \`${order.referenceCode}\`\n\n` +
          PaymentService.payBlock(order, lang) +
          `\n\n` +
          tr(
            `_Apenas se acredite el pago, tu QR y tu Kit de Stickers (3x3 cm) te llegan acá._`,
            `_Ojehepyme'ẽ rire, nde QR oguahẽta ko'ápe._`,
            `_Assim que o pagamento for confirmado, seu QR e Kit de Stickers chegam aqui._`,
            `_As soon as the payment is confirmed, your QR and Sticker Kit arrive here._`
          ),
      };
    }

    // AWAITING PAYMENT CONFIRMATION STATE
    if (state === 'AWAITING_PAYMENT_CONFIRMATION') {
      // El admin ya activó la cuenta (o entró un pago) pero el estado quedó
      // trabado acá → promover a miembro y seguir con el menú normal.
      if (user.status === 'ACTIVE') {
        await updateState('ACTIVE_MEMBER', {});
        return BotStateMachine.handleMessage(msg);
      }
      if (msg.mediaBuffer) return receiveProof(msg.mediaBuffer, msg.mediaFilename, msg.mediaMimeType);
      // "cambiar plan" / "otro plan" → vuelve a elegir.
      if (/\b(cambiar|otro|elegir|cambio)\b.{0,12}\bplan\b/.test(norm(cleanText))) {
        await updateState('STEP8_PAYMENT', {});
        return BotStateMachine.handleMessage({ ...msg, body: 'planes', routed: true });
      }
      if (cleanText.toUpperCase().includes('PAGAR') || cleanText.toUpperCase().includes('CONFIRMAR')) {
        const lastOrder = await prisma.paymentOrder.findFirst({
          where: { userId: user.id, status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
        });

        if (lastOrder) {
          // "PAGAR" ya NO activa a ciegas. Se consulta el pago REAL:
          //  - Bancard: get_confirmation sobre cada shop_process_id de la orden.
          //  - PIX / transferencia / alias: no hay verificación automática → queda
          //    pendiente hasta el webhook o la confirmación del admin.
          let approved = false;
          try {
            const ids: string[] = lastOrder.bancardProcessIds
              ? JSON.parse(lastOrder.bancardProcessIds)
              : [];
            for (const pid of ids) {
              const r = await BancardService.confirm({ shopProcessId: String(pid) }).catch(() => null);
              if (r?.approved) { approved = true; break; }
            }
          } catch {
            /* sin process ids / error de red → approved queda false */
          }

          if (approved) {
            await PaymentService.handlePaymentSuccess(lastOrder.referenceCode);
            return { replyText: T(`✅ *¡Pago confirmado!* Tu Bio-Pass está activo. Te envío tu QR y el kit de stickers.`, `✅ *Pagamento confirmado!* Seu Bio-Pass está ativo. Estou te enviando seu QR e o kit de adesivos.`, `✅ *Payment confirmed!* Your Bio-Pass is active. I'm sending you your QR and the sticker kit.`) };
          }

          const aliasOn = (await PaymentService.getPaymentMethods()).py.aliasEnabled || lastOrder.currency !== 'PYG';
          return {
            replyText:
              T(`⏳ *Todavía no veo tu pago acreditado.*\n\n` +
              `Si pagaste con *tarjeta/Bancard*, puede tardar 1–2 minutos: se activa solo.\n` +
              (lastOrder.proofAt
                ? `🧾 Ya recibimos tu comprobante: lo estamos verificando y te avisamos por acá.`
                : aliasOn
                  ? `Si pagaste por *alias / transferencia*, mandame acá la *foto del comprobante* y lo acreditamos.`
                  : `Si todavía no pagaste, usá el link de Bancard de abajo.`) +
              `\n\n` +
              PaymentService.payBlock(
                {
                  country: lastOrder.currency === 'PYG' ? 'PARAGUAY' : lastOrder.currency === 'BRL' ? 'BRASIL' : 'USA',
                  formattedAmount:
                    lastOrder.currency === 'PYG'
                      ? fmtGs(lastOrder.amount)
                      : lastOrder.currency === 'BRL'
                        ? fmtBrl(lastOrder.amount)
                        : fmtUsd(lastOrder.amount),
                  referenceCode: lastOrder.referenceCode,
                  paymentLink: `${config.frontendUrl}/checkout?ref=${lastOrder.referenceCode}`,
                  aliasInfo: aliasOn ? lastOrder.aliasInfo : null,
                  pixPayload: lastOrder.pixPayload,
                },
                lang
              ), `⏳ *Ainda não vejo seu pagamento creditado.*\n\n` +
              `Se você pagou com *cartão/Bancard*, pode levar 1–2 minutos: ativa sozinho.\n` +
              (lastOrder.proofAt
                ? `🧾 Já recebemos seu comprovante: estamos verificando e te avisamos por aqui.`
                : aliasOn
                  ? `Se você pagou por *alias / transferência*, me envie aqui a *foto do comprovante* e nós creditamos.`
                  : `Se ainda não pagou, use o link do Bancard abaixo.`) +
              `\n\n` +
              PaymentService.payBlock(
                {
                  country: lastOrder.currency === 'PYG' ? 'PARAGUAY' : lastOrder.currency === 'BRL' ? 'BRASIL' : 'USA',
                  formattedAmount:
                    lastOrder.currency === 'PYG'
                      ? fmtGs(lastOrder.amount)
                      : lastOrder.currency === 'BRL'
                        ? fmtBrl(lastOrder.amount)
                        : fmtUsd(lastOrder.amount),
                  referenceCode: lastOrder.referenceCode,
                  paymentLink: `${config.frontendUrl}/checkout?ref=${lastOrder.referenceCode}`,
                  aliasInfo: aliasOn ? lastOrder.aliasInfo : null,
                  pixPayload: lastOrder.pixPayload,
                },
                lang
              ), `⏳ *I don't see your payment credited yet.*\n\n` +
              `If you paid by *card/Bancard*, it can take 1–2 minutes: it activates automatically.\n` +
              (lastOrder.proofAt
                ? `🧾 We've received your receipt: we're verifying it and will let you know here.`
                : aliasOn
                  ? `If you paid by *alias / transfer*, send me the *photo of the receipt* here and we'll credit it.`
                  : `If you haven't paid yet, use the Bancard link below.`) +
              `\n\n` +
              PaymentService.payBlock(
                {
                  country: lastOrder.currency === 'PYG' ? 'PARAGUAY' : lastOrder.currency === 'BRL' ? 'BRASIL' : 'USA',
                  formattedAmount:
                    lastOrder.currency === 'PYG'
                      ? fmtGs(lastOrder.amount)
                      : lastOrder.currency === 'BRL'
                        ? fmtBrl(lastOrder.amount)
                        : fmtUsd(lastOrder.amount),
                  referenceCode: lastOrder.referenceCode,
                  paymentLink: `${config.frontendUrl}/checkout?ref=${lastOrder.referenceCode}`,
                  aliasInfo: aliasOn ? lastOrder.aliasInfo : null,
                  pixPayload: lastOrder.pixPayload,
                },
                lang
              )),
          };
        }
      }

      const aliasOnW = (await PaymentService.getPaymentMethods()).py.aliasEnabled;
      return {
        replyText: tr(
          `⏳ *Tu registro está completo: solo falta el pago para activar tu Bio-Pass.*\n\n` +
            (aliasOnW
              ? `• Escribí *PAGAR* y te vuelvo a pasar los datos (Bancard o Alias).\n• Si ya pagaste por alias, mandame la *foto del comprobante*.\n`
              : `• Escribí *PAGAR* y te vuelvo a pasar el link de pago con Bancard (tarjeta o QR).\n`) +
            `• Para elegir otro plan, escribí *CAMBIAR PLAN*.`,
          `⏳ *Oguahẽ pago añoite.* Ehai *PAGAR* térã emondo comprobante ra'anga.`,
          `⏳ *Seu cadastro está completo: falta só o pagamento.*\n\n• Escreva *PAGAR* para receber os dados de novo.\n• Se já pagou por transferência, envie a *foto do comprovante*.`,
          `⏳ *Your sign-up is complete: only the payment is missing.*\n\n• Type *PAGAR* to get the payment details again.\n• If you paid by transfer, send the *receipt photo*.`
        ),
      };
    }

    // ==========================================
    // REGISTERED ACTIVE MEMBER MENU & NLP ENGINE
    // ==========================================
    // Cuenta EN ESPERA (20 días sin pagar): datos intactos, QR apagado, sin multa.
    // Lo único que se atiende es la reactivación (o el comprobante del pago).
    if (user.status === 'CANCELLED') {
      if (msg.mediaBuffer) return receiveProof(msg.mediaBuffer, msg.mediaFilename, msg.mediaMimeType);
      return renewalInfo(
        tr(
          `⏸️ *Tu Bio-Pass está en espera por falta de pago.*\n\nTus datos, estudios y recetas siguen guardados — *no se borró nada* y no hay multa. Tu QR de emergencia está desactivado hasta que se regularice.\n\n*Para reactivarlo ahora:*`,
          `⏸️ *Ne Bio-Pass oha'arõ pago.* Nde datos oĩ gueteri.`,
          `⏸️ *Seu Bio-Pass está em espera por falta de pagamento.*\n\nSeus dados, exames e receitas continuam guardados — *nada foi apagado* e não há multa. Seu QR de emergência está desativado até regularizar.\n\n*Para reativar agora:*`,
          `⏸️ *Your Bio-Pass is on hold due to non-payment.*\n\nYour data, studies and prescriptions are still stored — *nothing was deleted* and there is no penalty. Your emergency QR is off until payment.\n\n*To reactivate now:*`
        )
      );
    }

    if (user.status === 'ACTIVE' || state === 'ACTIVE_MEMBER' || state.startsWith('ACTIVE_')) {
      // ---- Carga categorizada de medicamentos / recetas / estudios ----
      // El estado del miembro activo tiene "sub-modos" que se guardan en
      // onboardingState: ACTIVE_UPLOAD_MED | ACTIVE_UPLOAD_RX | ACTIVE_UPLOAD_STUDY
      // | ACTIVE_RX_CONFIRM | ACTIVE_ASK_CATEGORY. Fuera de esos, es el menú.
      const subMode =
        state === 'ACTIVE_UPLOAD_MED' ||
        state === 'ACTIVE_UPLOAD_RX' ||
        state === 'ACTIVE_UPLOAD_STUDY' ||
        state === 'ACTIVE_RX_CONFIRM' ||
        state === 'ACTIVE_ASK_CATEGORY' ||
        state === 'ACTIVE_REMINDER' ||
        state === 'ACTIVE_APPOINTMENTS' ||
        state === 'ACTIVE_DOWNLOAD_MENU' ||
        state === 'ACTIVE_DOWNLOAD_RANGE' ||
        state === 'ACTIVE_FREE_UPDATE' ||
        state === 'ACTIVE_LINK_PHONE' ||
        state.startsWith('ACTIVE_REMIND_') ||
        state.startsWith('ACTIVE_EDIT_') ||
        state.startsWith('ACTIVE_DOC_') ||
        state.startsWith('ACTIVE_CHURN_')
          ? state
          : 'ACTIVE_MEMBER';

      const meds = parseMedications(user.currentMedications);
      const lc = cleanText.toLowerCase();

      const extFrom = (filename?: string, mime?: string): string => {
        const fromName = (filename || '').toLowerCase().split('.').pop() || '';
        if (/^(jpg|jpeg|png|webp|pdf|heic)$/.test(fromName)) return fromName === 'jpeg' ? 'jpg' : fromName;
        const m = (mime || '').toLowerCase();
        if (m.includes('png')) return 'png';
        if (m.includes('pdf')) return 'pdf';
        if (m.includes('webp')) return 'webp';
        if (m.includes('heic') || m.includes('heif')) return 'heic';
        return 'jpg';
      };

      // Pregunta "¿qué mandaste?" — vale para uno o para toda una tanda de archivos.
      const askCategoryText = (n: number): string =>
        tr(
          (n > 1 ? `📎 Recibí *${n} archivos*. ¿Qué son?` : '📎 Recibí tu archivo. ¿Qué es?') +
            `\n\n*[1]* 💊 ${n > 1 ? 'Medicamentos' : 'Un medicamento'}\n*[2]* 📄 ${n > 1 ? 'Recetas' : 'Una receta'}\n*[3]* 🧪 ${n > 1 ? 'Estudios / análisis' : 'Un estudio / análisis'}\n*[4]* 🧾 Un comprobante de pago\n\n` +
            `_Podés seguir mandando archivos y elegir al final. Si fue sin querer, escribí "fue un error"._`,
          (n > 1 ? `📎 Ahupytýma *${n} archivo*. Mba'épa?` : "📎 Ahupytýma ne archivo. Mba'épa?") +
            `\n\n*[1]* 💊 Pohã\n*[2]* 📄 Receta\n*[3]* 🧪 Estudio\n*[4]* 🧾 Comprobante de pago`, (n > 1 ? `📎 Recebi *${n} arquivos*. O que são?` : '📎 Recebi seu arquivo. O que é?') +
            `\n\n*[1]* 💊 ${n > 1 ? 'Medicamentos' : 'Um medicamento'}\n*[2]* 📄 ${n > 1 ? 'Receitas' : 'Uma receita'}\n*[3]* 🧪 ${n > 1 ? 'Exames / análises' : 'Um exame / análise'}\n*[4]* 🧾 Um comprovante de pagamento\n\n` +
            `_Você pode continuar enviando arquivos e escolher no final. Se foi sem querer, digite "foi um erro"._`, (n > 1 ? `📎 I got *${n} files*. What are they?` : '📎 I got your file. What is it?') +
            `\n\n*[1]* 💊 ${n > 1 ? 'Medications' : 'A medication'}\n*[2]* 📄 ${n > 1 ? 'Prescriptions' : 'A prescription'}\n*[3]* 🧪 ${n > 1 ? 'Test results / lab work' : 'A test result / lab work'}\n*[4]* 🧾 A payment receipt\n\n` +
            `_You can keep sending files and choose at the end. If it was by accident, type "it was a mistake"._`
        );

      // Socio VENCIDO (dentro de los 20 días de gracia): sigue usando su menú, pero
      // antes no se enteraba de nada al abrirlo. Banner arriba con la fecha y el
      // plazo antes de que la cuenta quede en espera.
      let expiredBanner = '';
      if (user.status === 'EXPIRED') {
        const sub = await prisma.subscription.findFirst({ where: { userId: user.id }, orderBy: { expiryDate: 'desc' } }).catch(() => null);
        const exp = sub?.expiryDate ? new Date(sub.expiryDate) : null;
        const hold = exp ? new Date(exp.getTime() + 20 * 86400_000) : null;
        const ld = lang;
        expiredBanner = tr(
          `⚠️ *Tu Bio-Pass está vencido*${exp ? ` desde el ${fmtDateFor(exp, ld)}` : ''}. Escribí *RENOVAR* para pagar${hold ? ` — si no, el ${fmtDateFor(hold, ld)} queda en espera y se apaga tu QR de emergencia` : ''}.\n\n`,
          `⚠️ *Ne Bio-Pass opáma.* Ehai *RENOVAR* rehepyme'ẽ hag̃ua.\n\n`,
          `⚠️ *Seu Bio-Pass está vencido*${exp ? ` desde ${fmtDateFor(exp, ld)}` : ''}. Digite *RENOVAR* para pagar${hold ? ` — senão, em ${fmtDateFor(hold, ld)} fica em espera e seu QR de emergência é desativado` : ''}.\n\n`,
          `⚠️ *Your Bio-Pass has expired*${exp ? ` (since ${fmtDateFor(exp, ld)})` : ''}. Type *RENEW* to pay${hold ? ` — otherwise on ${fmtDateFor(hold, ld)} it goes on hold and your emergency QR is turned off` : ''}.\n\n`
        );
      }

      const activeMenu = (): string =>
        expiredBanner +
        tr(
          `👋 *Hola, ${user!.fullName || 'Titular Bio-Pass'}*\n\n` +
            `¿Qué querés hacer hoy?\n\n` +
            `*[1]* 💊 Cargar *medicamento* (lo que estás tomando)\n` +
            `*[2]* 📄 Cargar *receta* médica\n` +
            `*[3]* 🧪 Cargar *estudio* / evaluación médica\n` +
            `*[4]* 📁 Ver mi *perfil médico*\n` +
            `*[5]* ⏰ *Recordatorios de medicación* (horarios de tus remedios)\n` +
            `*[6]* 🩺 *Reservar con un doctor* · citas y turnos (especialidad, horario libre, turno)\n` +
            `*[7]* 🏷️ Descargar Kit de Stickers (3x3 cm) y QR\n` +
            `*[8]* ✏️ Modificar datos de mi perfil (contacto, dirección, etc.)\n` +
            `*[9]* 📥 *Descargar* (medicamentos, recetas, estudios, recordatorios, citas, stickers)\n` +
            `*[10]* 💬 Hablar con soporte\n\n` +
            `🎁 _Escribí *PROMO*: traé un cliente y ganá 1 mes gratis._\n` +
            `💳 _Escribí *RENOVAR* para ver tu vencimiento y cómo pagar._\n` +
            `🔔 _Escribí *NOTIFICACIONES* para activar alertas push en tu celular._\n` +
            `_Respondé con el número, mandá una foto/PDF, o un audio._`,
          `👋 *Mba'éichapa, ${user!.fullName || 'Titular Bio-Pass'}*\n\n` +
            `Mba'épa rejaposéta ko'ág̃a?\n\n` +
            `*[1]* 💊 Emombe'u *pohã* reiporúva\n` +
            `*[2]* 📄 Emombe'u *receta* médica\n` +
            `*[3]* 🧪 Emombe'u *estudio* médico\n` +
            `*[4]* 📁 Ahecha che *perfil médico*\n` +
            `*[5]* ⏰ *Momandu'a* pohã reheve\n` +
            `*[6]* 🩺 *Reservar* doctor rehe · turno médico\n` +
            `*[7]* 🏷️ Kit Stickers (3x3 cm) ha QR\n` +
            `*[8]* ✏️ Emoambue datos de perfil (contacto, óga renda, etc.)\n` +
            `*[9]* 📥 Emboguejy (pohã, receta, estudio, momandu'a, turno, sticker)\n` +
            `*[10]* 💬 Soporte ndive\n\n` +
            `🔔 _Ehai *NOTIFICACIONES* rehóvo emyendy hag̃ua alertas push._\n` +
            `_Embohovái papapy reheve, emondo ta'anga/PDF, térã ñe'ẽ._`, `👋 *Olá, ${user!.fullName || 'Titular Bio-Pass'}*\n\n` +
            `O que você quer fazer hoje?\n\n` +
            `*[1]* 💊 Adicionar *medicamento* (o que você está tomando)\n` +
            `*[2]* 📄 Adicionar *receita* médica\n` +
            `*[3]* 🧪 Adicionar *exame* / avaliação médica\n` +
            `*[4]* 📁 Ver meu *perfil médico*\n` +
            `*[5]* ⏰ *Lembretes de medicação* (horários dos seus remédios)\n` +
            `*[6]* 🩺 *Agendar com um médico* · consultas (especialidade, horário livre, agendamento)\n` +
            `*[7]* 🏷️ Baixar Kit de Adesivos (3x3 cm) e QR\n` +
            `*[8]* ✏️ Alterar dados do meu perfil (contato, endereço, etc.)\n` +
            `*[9]* 📥 *Baixar* (medicamentos, receitas, exames, lembretes, consultas, adesivos)\n` +
            `*[10]* 💬 Falar com o suporte\n\n` +
            `🎁 _Digite *PROMO*: traga um cliente e ganhe 1 mês grátis._\n` +
            `💳 _Digite *RENOVAR* para ver seu vencimento e como pagar._\n` +
            `🔔 _Digite *NOTIFICAÇÕES* para ativar alertas push no seu celular._\n` +
            `_Responda com o número, mande uma foto/PDF ou um áudio._`, `👋 *Hi, ${user!.fullName || 'Bio-Pass account holder'}*\n\n` +
            `What would you like to do today?\n\n` +
            `*[1]* 💊 Add a *medication* (what you're taking)\n` +
            `*[2]* 📄 Add a medical *prescription*\n` +
            `*[3]* 🧪 Add a *test result* / medical evaluation\n` +
            `*[4]* 📁 View my *medical profile*\n` +
            `*[5]* ⏰ *Medication reminders* (times for your medicines)\n` +
            `*[6]* 🩺 *Book with a doctor* · appointments (specialty, free slots, booking)\n` +
            `*[7]* 🏷️ Download Sticker Kit (3x3 cm) and QR\n` +
            `*[8]* ✏️ Edit my profile details (contact, address, etc.)\n` +
            `*[9]* 📥 *Download* (medications, prescriptions, medical records, reminders, appointments, stickers)\n` +
            `*[10]* 💬 Talk to support\n\n` +
            `🎁 _Type *PROMO*: bring a customer and get 1 month free._\n` +
            `💳 _Type *RENEW* to see your expiration date and how to pay._\n` +
            `🔔 _Type *NOTIFICATIONS* to turn on push alerts on your phone._\n` +
            `_Reply with the number, send a photo/PDF, or a voice note._`
        );

      // ---------- Baja voluntaria ("El Puente de la Empatía") ----------
      // Paso 1: detección y contención — motivo de la baja.
      const churnReasonText = (): string =>
        tr(
          `Hola, *${user!.fullName || 'titular Bio-Pass'}*. Notamos que querés dar de baja tu Bio-Pass. Lamentamos mucho que estés considerando dejarnos — valoramos enormemente el tiempo que compartimos.\n\n` +
            `Antes de despedirnos, ¿nos contás qué te motivó a tomar esta decisión?\n\n` +
            `*[1]* El servicio no cubrió mis expectativas\n` +
            `*[2]* El costo actual se me complica\n` +
            `*[3]* No estoy pudiendo pagar en este momento\n` +
            `*[4]* Otro motivo`,
          `Mba'éichapa, *${user!.fullName || 'titular Bio-Pass'}*. Rohecha reipotaha opa ne Bio-Pass. Emombe'úpa oréve mba'érepa?\n\n` +
            `*[1]* Servicio ndaha'éi porã\n*[2]* Hepyeteve\n*[3]* Ndaikatúi ahepyme'ẽ ko'ág̃a\n*[4]* Ambue mba'e`,
          `Olá, *${user!.fullName || 'titular Bio-Pass'}*. Notamos que você quer cancelar seu Bio-Pass. Lamentamos muito que esteja considerando nos deixar — valorizamos muito o tempo que compartilhamos.\n\n` +
            `Antes de nos despedirmos, você nos conta o que motivou essa decisão?\n\n` +
            `*[1]* O serviço não atendeu minhas expectativas\n` +
            `*[2]* O custo atual está complicado\n` +
            `*[3]* Não estou conseguindo pagar neste momento\n` +
            `*[4]* Outro motivo`,
          `Hi, *${user!.fullName || 'Bio-Pass member'}*. We noticed you want to cancel your Bio-Pass. We're sorry to see you considering leaving — we really value the time we've shared.\n\n` +
            `Before we say goodbye, could you tell us what led to this decision?\n\n` +
            `*[1]* The service didn't meet my expectations\n` +
            `*[2]* The current cost is a strain\n` +
            `*[3]* I can't make the payment right now\n` +
            `*[4]* Another reason`
        );

      // Paso 2: respuesta empática + regalo de 15 días, según motivo.
      const churnOfferText = (reason: '1' | '2' | '3' | '4'): string => {
        const name = user!.fullName || (lang === 'pt' ? 'titular' : lang === 'en' ? 'there' : 'titular');
        if (reason === '1') {
          return tr(
            `${name}, gracias por tu sinceridad. Si el servicio no estuvo a la altura de lo que esperabas, asumimos la responsabilidad — no queremos que te vayas con esa impresión. Nos gustaría revisar tu caso personalmente, y mientras tanto te regalamos *15 días de acceso libre* para que veas las mejoras que estamos implementando.\n\n¿Nos das la oportunidad de reivindicarnos?\n\n*[1]* Sí, dame esos 15 días\n*[2]* No, de todas formas quiero continuar con la baja`,
            `Aguyje ne sinceridad rehe. Roikuaave hag̃ua nde caso, romoï 15 ára tekoresãi rehe.\n\n*[1]* Heẽ\n*[2]* Nahániri, aikuaáma`,
            `${name}, obrigado pela sua sinceridade. Se o serviço não esteve à altura, assumimos a responsabilidade — não queremos que você vá com essa impressão. Gostaríamos de revisar seu caso pessoalmente e, enquanto isso, te damos *15 dias de acesso livre* para ver as melhorias que estamos implementando.\n\nVocê nos dá a chance de nos reabilitarmos?\n\n*[1]* Sim, quero esses 15 dias\n*[2]* Não, mesmo assim quero continuar com o cancelamento`,
            `${name}, thanks for your honesty. If the service didn't live up to what you expected, that's on us — we don't want you to leave with that impression. We'd like to personally review your case, and in the meantime we're giving you *15 days of free access* to see the improvements we're rolling out.\n\nWill you give us a chance to make it right?\n\n*[1]* Yes, give me those 15 days\n*[2]* No, I still want to go ahead with the cancellation`
          );
        }
        if (reason === '2' || reason === '3') {
          return tr(
            `${name}, te entendemos perfectamente. Las situaciones económicas complejas nos atraviesan a todos en algún momento, y lo más importante para nosotros no es una transacción, sino cuidar tu bienestar y el de tu familia. Queremos darte una mano real hoy.\n\n` +
              `No te pedimos que pagues ahora ni que te des de baja. Te regalamos *15 días de gracia total* en tu Bio-Pass, con acceso completo e ininterrumpido. Resolvé tus prioridades con tranquilidad — recién evaluamos el siguiente paso cuando estés recuperado.\n\n` +
              `¿Activamos este respiro para vos?\n\n*[1]* Sí, activar mis 15 días de gracia\n*[2]* No, de todas formas quiero continuar con la baja`,
            `Roikuaa porã ndéve. Romoï 15 ára gratis ne Bio-Pass-pe, ani rehepyme'ẽ ko'ág̃a.\n\n*[1]* Heẽ\n*[2]* Nahániri, aikuaáma`,
            `${name}, entendemos perfeitamente. Situações financeiras complexas atingem a todos em algum momento, e o mais importante para nós não é uma transação, mas cuidar do seu bem-estar e da sua família. Queremos te dar uma mão real hoje.\n\n` +
              `Não pedimos que pague agora nem que cancele. Damos a você *15 dias de cortesia total* no seu Bio-Pass, com acesso completo e ininterrupto. Resolva suas prioridades com tranquilidade — só avaliamos o próximo passo quando você estiver recuperado.\n\n` +
              `Ativamos essa folga para você?\n\n*[1]* Sim, ativar meus 15 dias de cortesia\n*[2]* Não, mesmo assim quero continuar com o cancelamento`,
            `${name}, we completely understand. Complex financial situations happen to all of us at some point, and what matters most to us isn't a transaction — it's looking after your wellbeing and your family's. We want to give you real help today.\n\n` +
              `We're not asking you to pay now or to cancel. We're giving you *15 full days of grace* on your Bio-Pass, with complete, uninterrupted access. Sort out your priorities in peace — we'll only look at next steps once you're back on your feet.\n\n` +
              `Shall we activate this breather for you?\n\n*[1]* Yes, activate my 15 grace days\n*[2]* No, I still want to go ahead with the cancellation`
          );
        }
        return tr(
          `${name}, gracias por contarnos. Antes de que te vayas, queremos ofrecerte algo: *15 días de acceso libre* a tu Bio-Pass, sin costo, para que lo pienses con calma y sigas contando con tu historial médico y tu QR de emergencia mientras tanto.\n\n¿Activamos este respiro para vos?\n\n*[1]* Sí, activar mis 15 días de gracia\n*[2]* No, de todas formas quiero continuar con la baja`,
          `Aguyje ore mombe'u haguã. Romoï 15 ára gratis.\n\n*[1]* Heẽ\n*[2]* Nahániri, aikuaáma`,
          `${name}, obrigado por nos contar. Antes de você ir, queremos te oferecer algo: *15 dias de acesso livre* ao seu Bio-Pass, sem custo, para você pensar com calma e continuar com seu histórico médico e seu QR de emergência enquanto isso.\n\nAtivamos essa folga para você?\n\n*[1]* Sim, ativar meus 15 dias de cortesia\n*[2]* Não, mesmo assim quero continuar com o cancelamento`,
          `${name}, thanks for telling us. Before you go, we'd like to offer you something: *15 days of free access* to your Bio-Pass, at no cost, so you can think it over calmly while still keeping your medical history and emergency QR active.\n\nShall we activate this breather for you?\n\n*[1]* Yes, activate my 15 grace days\n*[2]* No, I still want to go ahead with the cancellation`
        );
      };

      const churnAlreadyUsedText = (): string =>
        tr(
          `Ya usamos este mismo respiro con vos antes, así que esta vez no podemos repetirlo — pero antes de que te vayas, queremos que tengas presente algo importante.`,
          `Peteĩma roikuaa ko respiro. Ame'ẽ mboyve, oimeraẽ mba'e importante.`,
          `Já usamos essa mesma folga com você antes, então dessa vez não podemos repetir — mas antes de você ir, queremos que saiba de algo importante.`,
          `We've already used this same breather with you before, so we can't repeat it this time — but before you go, there's something important we want you to know.`
        );

      const churnAcceptedText = (expiry: Date): string => {
        const fecha = expiry.toLocaleDateString('es-PY', { day: '2-digit', month: '2-digit', year: 'numeric' });
        return tr(
          `Excelente, *${user!.fullName || ''}*. Tus *15 días de respiro* ya están activos en tu cuenta de Bio-Pass (vencimiento: ${fecha}). No tenés que hacer ningún trámite ni ingresar tarjetas ahora. Seguí disfrutando tu plataforma con total normalidad. Estamos para acompañarte. ¡Que tengas un gran día! 🙌\n\n_Escribí *MENU* para ver las opciones._`,
          `Néi! Ne 15 ára oñemyendýma (${fecha} peve). Ehai *MENU*.`,
          `Excelente, *${user!.fullName || ''}*. Seus *15 dias de folga* já estão ativos na sua conta Bio-Pass (vencimento: ${fecha}). Você não precisa fazer nenhum trâmite nem inserir cartões agora. Continue aproveitando sua plataforma normalmente. Estamos aqui para te acompanhar. Tenha um ótimo dia! 🙌\n\n_Escreva *MENU* para ver as opções._`,
          `Excellent, *${user!.fullName || ''}*. Your *15 grace days* are now active on your Bio-Pass account (expiry: ${fecha}). No paperwork or card details needed right now. Keep enjoying your platform as usual. We're here for you. Have a great day! 🙌\n\n_Type *MENU* to see the options._`
        );
      };

      // Paso 4: última instancia antes de la baja definitiva — pausar vs. borrar todo.
      const churnFinalText = (): string =>
        tr(
          `Comprendido, *${user!.fullName || ''}*. Respetamos tu decisión, pero antes de la baja definitiva queremos asegurarnos de que tengas presente algo importante.\n\n` +
            `Si cancelás ahora y eliminamos tu cuenta, vas a perder todo tu historial acumulado: tus registros de salud, tus estudios y recetas guardadas, y tus preferencias personalizadas. *Esto no se puede deshacer.*\n\n` +
            `Aunque no uses el servicio ahora, ¿qué te parece si simplemente *pausamos* tu perfil en vez de borrarlo? Así, si en el futuro decidís volver, todo tu historial va a estar ordenado y esperándote intacto — sin perder nada de lo que ya construiste. _(Mientras esté en pausa, tu QR de emergencia queda desactivado.)_\n\n` +
            `*[1]* Sí, dejámelo pausado y seguro para más adelante\n` +
            `*[2]* No, igual quiero borrar todo y dar la baja definitiva`,
          `Rorespeta ne decisión. Nde historial opáta cancelamo. ¿Ñamboyke térã ñamboguete opavave?\n\n*[1]* Emboyke la\n*[2]* Emboguete opavave`,
          `Entendido, *${user!.fullName || ''}*. Respeitamos sua decisão, mas antes do cancelamento definitivo queremos garantir que você tenha presente algo importante.\n\n` +
            `Se você cancelar agora e eliminarmos sua conta, vai perder todo o seu histórico acumulado: seus registros de saúde, exames e receitas salvos, e suas preferências personalizadas. *Isso não pode ser desfeito.*\n\n` +
            `Mesmo que você não use o serviço agora, que tal simplesmente *pausarmos* seu perfil em vez de apagá-lo? Assim, se no futuro decidir voltar, todo o seu histórico estará organizado e esperando por você intacto — sem perder nada do que já construiu. _(Enquanto estiver em pausa, seu QR de emergência fica desativado.)_\n\n` +
            `*[1]* Sim, deixe pausado e seguro para mais tarde\n` +
            `*[2]* Não, mesmo assim quero apagar tudo e cancelar definitivamente`,
          `Understood, *${user!.fullName || ''}*. We respect your decision, but before the final cancellation we want to make sure you're aware of something important.\n\n` +
            `If you cancel now and we delete your account, you'll lose your entire accumulated history: your health records, saved studies and prescriptions, and your personalized preferences. *This cannot be undone.*\n\n` +
            `Even if you're not using the service right now, what if we simply *paused* your profile instead of deleting it? That way, if you decide to come back in the future, your whole history will be organized and waiting for you, intact — without losing anything you've already built. _(While paused, your emergency QR is deactivated.)_\n\n` +
            `*[1]* Yes, keep it paused and safe for later\n` +
            `*[2]* No, I still want to delete everything and cancel for good`
        );

      const churnPausedText = (): string =>
        tr(
          `Listo, *${user!.fullName || ''}*. Tu cuenta quedó *pausada* — tu historial médico, estudios y recetas siguen intactos y a salvo. Tu QR de emergencia queda desactivado mientras estés en pausa.\n\nCuando quieras volver, escribime *REACTIVAR* y retomamos justo donde lo dejaste. Las puertas siempre están abiertas. 🤍`,
          `Oĩma, ne cuenta opytu'u. Ne historial opyta ha'ete. Ehai *REACTIVAR* eju jey haguã.`,
          `Pronto, *${user!.fullName || ''}*. Sua conta ficou *pausada* — seu histórico médico, exames e receitas continuam intactos e seguros. Seu QR de emergência fica desativado enquanto estiver em pausa.\n\nQuando quiser voltar, escreva *REATIVAR* e retomamos exatamente de onde parou. As portas estão sempre abertas. 🤍`,
          `Done, *${user!.fullName || ''}*. Your account is now *paused* — your medical history, studies and prescriptions remain intact and safe. Your emergency QR is deactivated while paused.\n\nWhenever you want to come back, just type *REACTIVATE* and we'll pick up right where you left off. The door is always open. 🤍`
        );

      const churnConfirmDeleteText = (): string =>
        tr(
          `Antes de continuar: esto es *irreversible*. Vamos a eliminar físicamente tu cuenta, tu historial médico, estudios, recetas y contactos de emergencia — no hay forma de recuperarlos después.\n\nSi estás seguro, escribí *CONFIRMAR* para proceder. Cualquier otra cosa cancela la baja y volvés al menú.`,
          `Ko'ã mba'e ndaikatuvéima ojevy. Ehai *CONFIRMAR* remboguete hag̃ua opavave. Ambue mba'e omboyke la baja.`,
          `Antes de continuar: isso é *irreversível*. Vamos eliminar fisicamente sua conta, histórico médico, exames, receitas e contatos de emergência — não há como recuperá-los depois.\n\nSe tiver certeza, escreva *CONFIRMAR* para prosseguir. Qualquer outra coisa cancela o cancelamento e você volta ao menu.`,
          `Before continuing: this is *irreversible*. We're going to permanently delete your account, medical history, studies, prescriptions and emergency contacts — there's no way to recover them afterwards.\n\nIf you're sure, type *CONFIRM* to proceed. Anything else cancels the cancellation and takes you back to the menu.`
        );

      const churnDeletedText = (): string =>
        tr(
          `Entendido, *${user!.fullName || ''}*. Procedimos a la eliminación total de tus registros de nuestros servidores, tal como lo solicitaste. Lamentamos ver partir tu historial, pero agradecemos el tiempo que compartimos con Bio-Pass. Las puertas siempre estarán abiertas. ¡Mucho éxito! 🙏`,
          `Oĩma. Roguete opavave nde registro. Aguyje ore ndive rejapo hag̃ua ko tiempo. Okẽ oĩ opáicha g̃uarã.`,
          `Entendido, *${user!.fullName || ''}*. Procedemos com a eliminação total dos seus registros dos nossos servidores, conforme solicitado. Lamentamos ver seu histórico partir, mas agradecemos o tempo que compartilhamos com o Bio-Pass. As portas estarão sempre abertas. Muito sucesso! 🙏`,
          `Understood, *${user!.fullName || ''}*. We've gone ahead and permanently deleted your records from our servers, as requested. We're sorry to see your history go, but we're grateful for the time we shared with Bio-Pass. The door will always be open. All the best! 🙏`
        );

      const medUpdateMsg = (r: {
        added: string[];
        updated: string[];
        list: Medication[];
        conflicts: string[];
      }): string => {
        const lines: string[] = [];
        if (r.added.length) lines.push(tr(`✅ Agregado: *${r.added.join(', ')}*`, `✅ Ojeagrega: *${r.added.join(', ')}*`, `✅ Adicionado: *${r.added.join(', ')}*`, `✅ Added: *${r.added.join(', ')}*`));
        if (r.updated.length) lines.push(tr(`♻️ Actualizado: *${r.updated.join(', ')}*`, `♻️ Oñemoambue: *${r.updated.join(', ')}*`, `♻️ Atualizado: *${r.updated.join(', ')}*`, `♻️ Updated: *${r.updated.join(', ')}*`));
        lines.push('');
        lines.push(tr(`💊 *Tu medicación actual (${r.list.length}):*`, `💊 *Ne pohã ko'ág̃agua (${r.list.length}):*`, `💊 *Sua medicação atual (${r.list.length}):*`, `💊 *Your current medications (${r.list.length}):*`));
        lines.push(formatMedications(r.list));
        if (r.conflicts.length) {
          lines.push('');
          lines.push(tr('⚠️ *Atención — posible interacción con tu ficha:*', '⚠️ *Ejesareko:*', '⚠️ *Atenção — possível interação com a sua ficha:*', '⚠️ *Warning — possible interaction with your record:*'));
          for (const c of r.conflicts) lines.push(`• ${c}`);
          lines.push(tr('_Confirmá con tu médico._', '_Eñemongeta nde médico ndive._', '_Confirme com seu médico._', '_Check with your doctor._'));
        }
        // Puente lista → recordatorio: si algún med recién agregado trae frecuencia,
        // ofrecer programarle el aviso a la hora de tomarlo.
        const withFreq = r.list.filter((m) => r.added.includes(m.name) && m.frequency);
        if (withFreq.length) {
          lines.push('');
          lines.push(
            tr(
              `⏰ _¿Querés que te avise a la hora de tomar *${withFreq.map((m) => m.name).join(', ')}*? Escribí *5* y te lo programo._`,
              `⏰ _Ehai *5* romomandu'a hag̃ua ndéve._`, `⏰ _Quer que eu te avise na hora de tomar *${withFreq.map((m) => m.name).join(', ')}*? Digite *5* e eu programo para você._`, `⏰ _Want me to remind you when it's time to take *${withFreq.map((m) => m.name).join(', ')}*? Type *5* and I'll set it up for you._`
            )
          );
        }
        return lines.join('\n');
      };

      const persistMeds = async (list: Medication[]) => {
        await prisma.user.update({ where: { id: user!.id }, data: { currentMedications: JSON.stringify(list) } });
      };

      const ingestMedFromInput = async (opts: {
        buffer?: Buffer;
        filename?: string;
        text?: string;
        source: 'manual' | 'photo' | 'receta';
      }) => {
        const extracted = await OcrAiService.extractMedications({
          buffer: opts.buffer,
          filename: opts.filename,
          text: opts.text,
        });
        if (!extracted.length) return null;
        const { list, added, updated } = mergeMedications(meds, extracted, opts.source);
        await persistMeds(list);
        const conflicts = medicationConflicts(list, user!.severeAllergies, user!.contraindicatedMeds);
        return { list, added, updated, conflicts };
      };

      const saveReceta = async (buffer: Buffer, filename: string) => {
        const saved = await StorageService.saveFile(
          'medical_studies',
          `rx_${user!.id}_${Date.now()}${Math.random().toString(36).slice(2, 6)}.${extFrom(filename, msg.mediaMimeType)}`,
          buffer
        );
        const rx = await OcrAiService.processPrescription(buffer, filename);
        await prisma.medicalStudy.create({
          data: {
            userId: user!.id,
            title: rx.diagnosis ? `Receta — ${rx.diagnosis}` : 'Receta médica',
            studyType: 'PRESCRIPTION',
            studyDate: rx.studyDate || new Date(),
            fileUrl: saved.fileUrl,
            ocrRawText: ZeroKnowledgeSecurity.kmsEncrypt(rx.rawText),
            aiSummary: ZeroKnowledgeSecurity.kmsEncrypt(rx.aiSummary),
            contentEncrypted: !!process.env.KMS_KEY,
          },
        });
        return rx;
      };

      const recetaReply = async (rx: Awaited<ReturnType<typeof saveReceta>>): Promise<BotResponse> => {
        if (rx.medications.length) {
          await updateState('ACTIVE_RX_CONFIRM', { pendingRxMeds: rx.medications });
          const listStr = rx.medications
            .map((m) => {
              const bits = [m.dose, m.frequency].filter(Boolean).join(' · ');
              return `• *${m.name}*${bits ? ` — ${bits}` : ''}`;
            })
            .join('\n');
          return {
            replyText: tr(
              `✅ *Receta guardada en tu bóveda.*\n\n💊 Vi estos medicamentos:\n${listStr}\n\n` +
                `¿Los agrego a tu *Medicación actual*?\n*[1]* Sí   *[2]* No, solo la receta`,
              `✅ *Receta oñeguarda.*\n\n💊 Pohã ojejuhúva:\n${listStr}\n\n` +
                `¿Ambojoapy ne *pohã ko'ág̃aguápe*?\n*[1]* Heẽ   *[2]* Nahániri`, `✅ *Receita salva no seu cofre.*\n\n💊 Vi estes medicamentos:\n${listStr}\n\n` +
                `Quer que eu adicione à sua *Medicação atual*?\n*[1]* Sim   *[2]* Não, só a receita`, `✅ *Prescription saved in your vault.*\n\n💊 I found these medications:\n${listStr}\n\n` +
                `Should I add them to your *Current medications*?\n*[1]* Yes   *[2]* No, just the prescription`
            ),
          };
        }
        return {
          replyText: tr(
            `✅ *Receta guardada en tu bóveda cifrada.*\n\n_Mandá otra o escribí *LISTO*._`,
            `✅ *Receta oñeguarda nde bóvedape.*\n\n_Emondo ambue térã ehai *LISTO*._`, `✅ *Receita salva no seu cofre criptografado.*\n\n_Envie outra ou digite *PRONTO*._`, `✅ *Prescription saved in your encrypted vault.*\n\n_Send another one or type *DONE*._`
          ),
        };
      };

      // Estudios / documentos médicos: NO se transcriben ni se analizan — se guardan
      // tal cual (foto o PDF) en la bóveda. El titular clasifica, el sistema archiva.
      const saveEstudio = async (buffer: Buffer, filename: string): Promise<BotResponse> => {
        const ext = extFrom(filename, msg.mediaMimeType);
        const saved = await StorageService.saveFile('medical_studies', `study_${user!.id}_${Date.now()}${Math.random().toString(36).slice(2, 6)}.${ext}`, buffer);
        const baseName = (filename || '')
          .replace(/\.[a-z0-9]+$/i, '')
          .replace(/[_-]+/g, ' ')
          .trim();
        // Nombres genéricos o INTERNOS (el archivo temporal "pending_<userId>_<ts>"
        // salía como título: "pending ee346d33 5b3f … 1796695402751").
        const title = baseName && baseName.length > 2 && !/^(estudio|image|img|photo|whatsapp|documento|scan|file|pending|study|med|rx|upload|tmp|temp)\b/i.test(baseName) && !/\b[0-9a-f]{8}\b|\d{12,}/i.test(baseName)
          ? baseName.slice(0, 80)
          : `${T('Documento médico', 'Documento médico', 'Medical document')} ${new Date().toLocaleDateString(lang === 'en' ? 'en-GB' : lang === 'pt' ? 'pt-BR' : 'es-PY', { timeZone: config.timezone })}`;
        await prisma.medicalStudy.create({
          data: { userId: user!.id, title, studyType: 'OTHER', studyDate: new Date(), fileUrl: saved.fileUrl },
        });
        return {
          replyText: tr(
            `✅ *Guardado en tu bóveda cifrada.*\n_Solo vos y tu médico pueden verlo con tu PIN._\n\n_Mandá otro archivo o escribí *LISTO*._`,
            `✅ *Oñeguarda nde bóvedape.*\n\n_Emondo ambue térã ehai *LISTO*._`, `✅ *Salvo no seu cofre criptografado.*\n_Só você e seu médico podem ver com o seu PIN._\n\n_Envie outro arquivo ou digite *PRONTO*._`, `✅ *Saved in your encrypted vault.*\n_Only you and your doctor can see it with your PIN._\n\n_Send another file or type *DONE*._`
          ),
        };
      };

      const profileSummary = async (): Promise<string> => {
        const contact =
          user!.emergencyContacts?.[0] ||
          (await prisma.emergencyContact.findFirst({ where: { userId: user!.id, isPrimary: true } }));
        const studies = await prisma.medicalStudy.findMany({
          where: { userId: user!.id },
          orderBy: [{ studyDate: 'desc' }, { createdAt: 'desc' }],
        });
        const rx = studies.filter((s) => s.studyType === 'PRESCRIPTION');
        const est = studies.filter((s) => s.studyType !== 'PRESCRIPTION');
        // Antes cortaba en 5 sin avisar: el encabezado decía "(9)" y se veían 5.
        // El tope alto solo evita pasar el largo máximo de un mensaje de WhatsApp.
        const ROWS_MAX = 60;
        const rows = (arr: typeof studies): string => {
          if (!arr.length) return tr('_Nada cargado._', '_Ndaipóri._', '_Nada cadastrado._', '_Nothing added yet._');
          // Fecha sola guardada a medianoche UTC (cargas web) → mostrar ese mismo día,
          // no el anterior (misma regla que en la descarga de documentos).
          const fmt = (v: Date) => {
            const dateOnly = v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0;
            return v.toLocaleDateString('es-PY', { timeZone: dateOnly ? 'UTC' : config.timezone });
          };
          const lines = arr.slice(0, ROWS_MAX).map((s) => `• ${s.title} — ${fmt(s.studyDate || s.createdAt)}`);
          if (arr.length > ROWS_MAX) {
            lines.push(tr(`_… y ${arr.length - ROWS_MAX} más. Escribí *9* para descargarlos todos._`, `_… ha ${arr.length - ROWS_MAX} ve. Ehai *9*._`, `_… e mais ${arr.length - ROWS_MAX}. Digite *9* para baixar todos._`, `_… and ${arr.length - ROWS_MAX} more. Type *9* to download them all._`));
          }
          return lines.join('\n');
        };
        const conflicts = medicationConflicts(meds, user!.severeAllergies, user!.contraindicatedMeds);
        const reminders = await prisma.medicationReminder.findMany({
          where: { userId: user!.id, OR: [{ NOT: { kind: 'APPOINTMENT' } }, { whenAt: { gte: new Date() } }] },
          orderBy: { createdAt: 'asc' },
          select: {
            kind: true, scheduleKind: true, medication: true, dose: true, times: true,
            intervalHours: true, nextDoseAt: true, whenAt: true, endsAt: true, active: true,
          },
        });
        const remBlock = reminders.length
          ? `\n⏰ *${tr('Recordatorios y turnos activos', "Momandu'a", 'Lembretes e consultas ativos', 'Active reminders and appointments')} (${reminders.length}):*\n${MedicationReminderService.format(reminders)}\n`
          : '';

        let condStr = tr('Ninguna declarada', 'Ndaipóri', 'Nenhuma declarada', 'None declared');
        try {
          const arr = user!.emergencyConditions ? JSON.parse(user!.emergencyConditions) : [];
          if (Array.isArray(arr) && arr.length) condStr = arr.join(', ');
        } catch {
          if (user!.emergencyConditions) condStr = user!.emergencyConditions;
        }

        const contactBlock = contact
          ? `🚨 *${tr('CONTACTO DE EMERGENCIA', 'CONTACTO DE EMERGENCIA', 'CONTATO DE EMERGÊNCIA', 'EMERGENCY CONTACT')}:*\n• ${contact.fullName} — 📞 ${contact.phoneNumber}${contact.relationship ? ` (${contact.relationship})` : ''}\n\n`
          : `🚨 *${tr('CONTACTO DE EMERGENCIA', 'CONTACTO DE EMERGENCIA', 'CONTATO DE EMERGÊNCIA', 'EMERGENCY CONTACT')}:*\n_${tr('Sin contacto asignado — escribí 8 para agregar uno.', 'Ndaipóri contacto.', 'Sem contato definido — digite 8 para adicionar um.', 'No contact assigned — type 8 to add one.')}_\n\n`;

        const bloodStr = user!.bloodType ? ` | 🩸 *Grupo:* ${user!.bloodType}` : '';
        const idLine = T(user!.ciNumber ? `🆔 *Cédula:* ${user!.ciNumber}${bloodStr}` : '', user!.ciNumber ? `🆔 *Documento:* ${user!.ciNumber}${bloodStr}` : '', user!.ciNumber ? `🆔 *ID card:* ${user!.ciNumber}${bloodStr}` : '');

        return T((
          `📁 *${tr('TU PASAPORTE MÉDICO BIO-PASS', 'NE PASAPORTE MÉDICO BIO-PASS', 'SEU PASSAPORTE MÉDICO BIO-PASS', 'YOUR BIO-PASS MEDICAL PASSPORT')}*\n\n` +
          `👤 *Titular:* ${user!.fullName || 'Usuario Bio-Pass'}\n` +
          (idLine ? `${idLine}\n` : '') +
          (user!.address ? `🏠 *Domicilio:* ${user!.address}\n` : '') +
          (user!.email ? `📧 *Correo:* ${user!.email}\n` : '') +
          `\n` +
          contactBlock +
          `⚠️ *${tr('ALERTAS CRÍTICAS DE SALUD', 'ALERTAS CRÍTICAS', 'ALERTAS CRÍTICOS DE SAÚDE', 'CRITICAL HEALTH ALERTS')}:*\n` +
          `• *Alergias severas:* ${user!.severeAllergies || tr('Ninguna declarada', 'Ndaipóri', 'Nenhuma declarada', 'None declared')}\n` +
          `• *Condiciones preexistentes:* ${condStr}\n` +
          (user!.contraindicatedMeds && user!.contraindicatedMeds !== 'Ninguno declarado' ? `• *Medicamentos contraindicados:* ${user!.contraindicatedMeds}\n` : '') +
          `\n💊 *${tr('Medicación actual', "Pohã ko'ág̃agua", 'Medicação atual', 'Current medications')} (${meds.length}):*\n` +
          `${meds.length ? formatMedications(meds, { max: 10 }) : tr('_Sin medicamentos cargados._', '_Ndaipóri pohã._', '_Sem medicamentos cadastrados._', '_No medications added._')}\n` +
          remBlock +
          `\n📄 *${tr('Recetas guardadas', 'Receta', 'Receitas salvas', 'Saved prescriptions')} (${rx.length}):*\n${rows(rx)}\n\n` +
          `🧪 *${tr('Estudios médicos', 'Estudio', 'Exames médicos', 'Medical records')} (${est.length}):*\n${rows(est)}\n` +
          (conflicts.length ? `\n⚠️ *${tr('Interacción detectada', 'Ejesareko', 'Interação detectada', 'Interaction detected')}:*\n${conflicts.map((c) => `• ${c}`).join('\n')}\n` : '') +
          `\n🌐 *Ficha QR de Rescate:* ${config.publicEmergencyBaseUrl}/${user!.emergencyToken}\n` +
          `🔐 *Acceso Web (con tu PIN):* https://bio-pass.cnid.com.py/\n\n` +
          tr('_Escribí *8* para modificar datos o *MENU* para volver._', '_Ehai *8* emoambue hag̃ua térã *MENU*._', '_Digite *8* para alterar dados ou *MENU* para voltar._', '_Type *8* to edit your details or *MENU* to go back._')
        ), (
          `📁 *${tr('TU PASAPORTE MÉDICO BIO-PASS', 'NE PASAPORTE MÉDICO BIO-PASS', 'SEU PASSAPORTE MÉDICO BIO-PASS', 'YOUR BIO-PASS MEDICAL PASSPORT')}*\n\n` +
          `👤 *Titular:* ${user!.fullName || 'Usuário Bio-Pass'}\n` +
          (idLine ? `${idLine}\n` : '') +
          (user!.address ? `🏠 *Endereço:* ${user!.address}\n` : '') +
          (user!.email ? `📧 *E-mail:* ${user!.email}\n` : '') +
          `\n` +
          contactBlock +
          `⚠️ *${tr('ALERTAS CRÍTICAS DE SALUD', 'ALERTAS CRÍTICAS', 'ALERTAS CRÍTICOS DE SAÚDE', 'CRITICAL HEALTH ALERTS')}:*\n` +
          `• *Alergias graves:* ${user!.severeAllergies || tr('Ninguna declarada', 'Ndaipóri', 'Nenhuma declarada', 'None declared')}\n` +
          `• *Condições preexistentes:* ${condStr}\n` +
          (user!.contraindicatedMeds && user!.contraindicatedMeds !== 'Ninguno declarado' ? `• *Medicamentos contraindicados:* ${user!.contraindicatedMeds}\n` : '') +
          `\n💊 *${tr('Medicación actual', "Pohã ko'ág̃agua", 'Medicação atual', 'Current medications')} (${meds.length}):*\n` +
          `${meds.length ? formatMedications(meds, { max: 10 }) : tr('_Sin medicamentos cargados._', '_Ndaipóri pohã._', '_Sem medicamentos cadastrados._', '_No medications added._')}\n` +
          remBlock +
          `\n📄 *${tr('Recetas guardadas', 'Receta', 'Receitas salvas', 'Saved prescriptions')} (${rx.length}):*\n${rows(rx)}\n\n` +
          `🧪 *${tr('Estudios médicos', 'Estudio', 'Exames médicos', 'Medical records')} (${est.length}):*\n${rows(est)}\n` +
          (conflicts.length ? `\n⚠️ *${tr('Interacción detectada', 'Ejesareko', 'Interação detectada', 'Interaction detected')}:*\n${conflicts.map((c) => `• ${c}`).join('\n')}\n` : '') +
          `\n🌐 *Ficha QR de Resgate:* ${config.publicEmergencyBaseUrl}/${user!.emergencyToken}\n` +
          `🔐 *Acesso Web (com seu PIN):* https://bio-pass.cnid.com.py/\n\n` +
          tr('_Escribí *8* para modificar datos o *MENU* para volver._', '_Ehai *8* emoambue hag̃ua térã *MENU*._', '_Digite *8* para alterar dados ou *MENU* para voltar._', '_Type *8* to edit your details or *MENU* to go back._')
        ), (
          `📁 *${tr('TU PASAPORTE MÉDICO BIO-PASS', 'NE PASAPORTE MÉDICO BIO-PASS', 'SEU PASSAPORTE MÉDICO BIO-PASS', 'YOUR BIO-PASS MEDICAL PASSPORT')}*\n\n` +
          `👤 *Account holder:* ${user!.fullName || 'Bio-Pass user'}\n` +
          (idLine ? `${idLine}\n` : '') +
          (user!.address ? `🏠 *Address:* ${user!.address}\n` : '') +
          (user!.email ? `📧 *Email:* ${user!.email}\n` : '') +
          `\n` +
          contactBlock +
          `⚠️ *${tr('ALERTAS CRÍTICAS DE SALUD', 'ALERTAS CRÍTICAS', 'ALERTAS CRÍTICOS DE SAÚDE', 'CRITICAL HEALTH ALERTS')}:*\n` +
          `• *Severe allergies:* ${user!.severeAllergies || tr('Ninguna declarada', 'Ndaipóri', 'Nenhuma declarada', 'None declared')}\n` +
          `• *Pre-existing conditions:* ${condStr}\n` +
          (user!.contraindicatedMeds && user!.contraindicatedMeds !== 'Ninguno declarado' ? `• *Contraindicated medications:* ${user!.contraindicatedMeds}\n` : '') +
          `\n💊 *${tr('Medicación actual', "Pohã ko'ág̃agua", 'Medicação atual', 'Current medications')} (${meds.length}):*\n` +
          `${meds.length ? formatMedications(meds, { max: 10 }) : tr('_Sin medicamentos cargados._', '_Ndaipóri pohã._', '_Sem medicamentos cadastrados._', '_No medications added._')}\n` +
          remBlock +
          `\n📄 *${tr('Recetas guardadas', 'Receta', 'Receitas salvas', 'Saved prescriptions')} (${rx.length}):*\n${rows(rx)}\n\n` +
          `🧪 *${tr('Estudios médicos', 'Estudio', 'Exames médicos', 'Medical records')} (${est.length}):*\n${rows(est)}\n` +
          (conflicts.length ? `\n⚠️ *${tr('Interacción detectada', 'Ejesareko', 'Interação detectada', 'Interaction detected')}:*\n${conflicts.map((c) => `• ${c}`).join('\n')}\n` : '') +
          `\n🌐 *Rescue QR record:* ${config.publicEmergencyBaseUrl}/${user!.emergencyToken}\n` +
          `🔐 *Web access (with your PIN):* https://bio-pass.cnid.com.py/\n\n` +
          tr('_Escribí *8* para modificar datos o *MENU* para volver._', '_Ehai *8* emoambue hag̃ua térã *MENU*._', '_Digite *8* para alterar dados ou *MENU* para voltar._', '_Type *8* to edit your details or *MENU* to go back._')
        ));
      };

      // ---- Diálogo guiado de recordatorios / turnos (sub-modos ACTIVE_REMIND_*) ----
      // Cada paso interpreta la respuesta (texto o audio transcripto), la guarda en
      // `onboardingData.rdraft` y `advance()` decide la siguiente pregunta o la
      // confirmación final. Reusa MedicationReminderService (parse/IA + describe/create).
      const REMIND_STATE: Record<string, string> = {
        name: 'ACTIVE_REMIND_NAME',
        sched: 'ACTIVE_REMIND_SCHED',
        last: 'ACTIVE_REMIND_LAST',
        dose: 'ACTIVE_REMIND_DOSE',
        when: 'ACTIVE_REMIND_WHEN',
        lead: 'ACTIVE_REMIND_LEAD',
        range: 'ACTIVE_REMIND_RANGE',
        '': 'ACTIVE_REMIND_CONFIRM',
      };
      // Preguntas del diálogo guiado de recordatorios — en el idioma del socio
      // (antes salían siempre en español, también para socios PT/EN).
      const remindQuestion = (step: string, d: Partial<ReminderDraft>): string => {
        const appt = d.kind === 'APPOINTMENT';
        switch (step) {
          case 'name':
            return appt
              ? T('🩺 ¿De qué es el turno? (ej: _"Cardiólogo"_, _"Control con la Dra. López"_)', '🩺 De que é a consulta? (ex: _"Cardiologista"_, _"Retorno com a Dra. López"_)', '🩺 What is the appointment for? (e.g. _"Cardiologist"_, _"Check-up with Dr. López"_)')
              : T('💊 ¿Cómo se llama el medicamento?', '💊 Qual é o nome do medicamento?', "💊 What's the name of the medication?");
          case 'sched':
            return T(
              '⏰ ¿Cada cuánto lo tomás?\n*[1]* cada 2 h · *[2]* cada 4 h · *[3]* cada 6 h · *[4]* cada 8 h · *[5]* cada 12 h\n_O escribime otro intervalo ("cada 10 horas", "cada 2 días") o los horarios fijos ("08:00 y 20:00")._',
              '⏰ De quanto em quanto você toma?\n*[1]* a cada 2 h · *[2]* a cada 4 h · *[3]* a cada 6 h · *[4]* a cada 8 h · *[5]* a cada 12 h\n_Ou escreva outro intervalo ("a cada 10 horas", "a cada 2 dias") ou horários fixos ("08:00 e 20:00")._',
              '⏰ How often do you take it?\n*[1]* every 2 h · *[2]* every 4 h · *[3]* every 6 h · *[4]* every 8 h · *[5]* every 12 h\n_Or type another interval ("every 10 hours", "every 2 days") or fixed times ("08:00 and 20:00")._'
            );
          case 'last':
            return T('🕒 ¿Cuándo tomaste la última vez? (ej: _"hace 1 hora"_, _"recién"_, _"a las 14:00"_)', '🕒 Quando você tomou pela última vez? (ex: _"há 1 hora"_, _"agora há pouco"_, _"às 14:00"_)', '🕒 When did you last take it? (e.g. _"1 hour ago"_, _"just now"_, _"at 14:00"_)');
          case 'dose':
            return T('💊 ¿Qué cantidad por toma? (ej: _"1 comprimido"_, _"10 ml"_, _"1 cucharada"_)\n_Escribí *NADA* si no aplica._', '💊 Qual a quantidade por dose? (ex: _"1 comprimido"_, _"10 ml"_, _"1 colher"_)\n_Escreva *NADA* se não se aplica._', '💊 How much per dose? (e.g. _"1 tablet"_, _"10 ml"_, _"1 spoon"_)\n_Type *NONE* if it doesn\'t apply._');
          case 'when':
            return T('📅 ¿Qué día y hora es el turno? (ej: _"mañana 9:00"_, _"15/10 a las 14:30"_)', '📅 Que dia e hora é a consulta? (ex: _"amanhã 9:00"_, _"15/10 às 14:30"_)', '📅 What day and time is the appointment? (e.g. _"tomorrow 9:00"_, _"15/10 at 14:30"_)');
          case 'range':
            return appt
              ? T(
                  '📆 ¿*Desde cuándo* y *hasta cuándo* te aviso de esta cita?\n• _"del 01/10/2026 al 14/10/2026"_\n• _"hasta el 14 de octubre"_\n\n_Escribí *LISTO* para lo normal: te aviso hasta el día del turno y después para solo._',
                  '📆 *Desde quando* e *até quando* te aviso desta consulta?\n• _"de 01/10/2026 a 14/10/2026"_\n• _"até 14 de outubro"_\n\n_Escreva *LISTO* para o normal: aviso até o dia da consulta e depois paro sozinho._',
                  '📆 *From when* and *until when* should I remind you of this appointment?\n• _"from 01/10/2026 to 14/10/2026"_\n• _"until October 14"_\n\n_Type *LISTO* for the usual: I remind you until the day of the appointment and then stop._'
                )
              : T(
                  '📆 ¿*Desde cuándo* y *hasta cuándo* te aviso?\n• _"desde hoy por 7 días"_\n• _"del 01/10/2026 al 31/10/2026"_\n• _"hasta el 30 de abril"_\n\n_Escribí *SIEMPRE* si es un tratamiento permanente (no se corta solo)._',
                  '📆 *Desde quando* e *até quando* te aviso?\n• _"desde hoje por 7 dias"_\n• _"de 01/10/2026 a 31/10/2026"_\n• _"até 30 de abril"_\n\n_Escreva *SIEMPRE* se for um tratamento contínuo (não para sozinho)._',
                  '📆 *From when* and *until when* should I remind you?\n• _"from today for 7 days"_\n• _"from 01/10/2026 to 31/10/2026"_\n• _"until April 30"_\n\n_Type *SIEMPRE* if it is an ongoing treatment (it never stops on its own)._'
                );
          case 'lead':
            return T(
              '⏱️ ¿Con cuánta anticipación te aviso? Escribime lo que quieras — _"10 minutos antes"_, _"media hora antes"_, _"2 horas antes"_, _"el día antes"_… lo que necesites.\n_Si no estás seguro, escribí *LISTO* y te aviso 30 minutos antes (y de nuevo 10 minutos antes)._',
              '⏱️ Com quanta antecedência te aviso? Escreva o que quiser — _"10 minutos antes"_, _"meia hora antes"_, _"2 horas antes"_, _"1 dia antes"_…\n_Se não tiver certeza, escreva *LISTO* e te aviso 30 minutos antes (e de novo 10 minutos antes)._',
              '⏱️ How far in advance should I remind you? Type whatever you like — _"10 minutes before"_, _"half an hour before"_, _"2 hours before"_, _"1 day before"_…\n_If unsure, type *LISTO* and I\'ll remind you 30 minutes before (and again 10 minutes before)._'
            );
          default:
            return '';
        }
      };
      const advanceRemind = async (d: Partial<ReminderDraft>): Promise<BotResponse> => {
        const step = MedicationReminderService.draftNextStep(d);
        await updateState(REMIND_STATE[step] || 'ACTIVE_REMIND_CONFIRM', { rdraft: d });
        if (step === '') {
          return {
            replyText:
              T(`📋 *Confirmá ${d.kind === 'APPOINTMENT' ? 'la cita' : 'el recordatorio de medicación'}:*\n\n${MedicationReminderService.describeDraft(d)}\n\n` +
              `*[1]* Sí, guardar   *[2]* No`, `📋 *Confirme ${d.kind === 'APPOINTMENT' ? 'a consulta' : 'o lembrete de medicação'}:*\n\n${MedicationReminderService.describeDraft(d)}\n\n` +
              `*[1]* Sim, salvar   *[2]* Não`, `📋 *Confirm ${d.kind === 'APPOINTMENT' ? 'the appointment' : 'the medication reminder'}:*\n\n${MedicationReminderService.describeDraft(d)}\n\n` +
              `*[1]* Yes, save   *[2]* No`),
          };
        }
        return { replyText: remindQuestion(step, d) };
      };
      // ¿Este texto que llegó en medio de OTRO sub-modo (subir foto de receta/
      // estudio/medicamento…) es en realidad un pedido de agendar un turno o
      // armar un recordatorio? Confirmado en vivo: "quiero registrar una cita
      // médica con el Dr. Alonso mañana..." mandado estando en "Cargar estudio"
      // seguía recibiendo "mandá la foto del estudio" en loop — nunca se
      // reconocía que el mensaje no tenía NADA que ver con subir un archivo.
      const tryStartReminderFromText = async (text: string): Promise<BotResponse | null> => {
        const lo = norm(text);
        if (
          !lo ||
          !/\b(cita|turno|consulta|record[aá]me|recu[eé]rdame|hac[eé]me\s+recordar|avis[aá]me|hagas?\s+recordar)\b/.test(lo)
        ) {
          return null;
        }
        const parsed = await MedicationReminderService.parseReminderRequest(text);
        if (!parsed.medication && !parsed.whenAt && !parsed.times?.length && !parsed.intervalHours) return null;
        await updateState('ACTIVE_REMINDER', { rdraft: null });
        return advanceRemind(parsed);
      };
      const parseTimesLoose = (s: string): string[] => {
        const viaParse = MedicationReminderService.parse(`medic ${s}`)?.times || [];
        if (viaParse.length) return viaParse;
        const nums = (s.match(/\b\d{1,2}(?::\d{2})?\b/g) || [])
          .map((x) => {
            const [h, m] = x.split(':');
            return `${String(+h).padStart(2, '0')}:${m || '00'}`;
          })
          .filter((x) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x));
        return Array.from(new Set(nums)).sort();
      };


      // ---- Dos submenús SEPARADOS: [5] Recordatorios de medicación · [6] Citas y turnos ----
      // Antes era uno solo ("Recordatorios y turnos") con los ejemplos y la lista
      // mezclados; cada uno tiene ahora su lista, su numeración ("borrar 2" se refiere
      // a ESA lista), sus ejemplos y sus instrucciones.
      const reminderSelect = {
        id: true, kind: true, scheduleKind: true, medication: true, dose: true, times: true,
        intervalHours: true, nextDoseAt: true, whenAt: true, startsAt: true, endsAt: true, active: true,
        leadMinutes: true, anchorAt: true,
      } as const;
      const listMedReminders = () =>
        prisma.medicationReminder.findMany({ where: { userId: user!.id, NOT: { kind: 'APPOINTMENT' } }, orderBy: { createdAt: 'asc' }, select: reminderSelect });
      // Solo citas que todavía no pasaron, de la más cercana a la más lejana.
      const listAppointments = () =>
        prisma.medicationReminder.findMany({ where: { userId: user!.id, kind: 'APPOINTMENT', whenAt: { gte: new Date() } }, orderBy: { whenAt: 'asc' }, select: reminderSelect });
      // Reservas con doctor del catálogo que esperan el pago: todavía no tienen
      // recordatorio espejo, así que antes NO aparecían en [6] ("No tenés citas") y
      // el paciente no podía verlas ni liberarlas.
      const pendingPayAppts = (): Promise<any[]> =>
        prisma.appointment
          .findMany({ where: { userId: user!.id, status: 'PENDING_PAYMENT', whenAt: { gt: new Date() } }, include: { doctor: true, paymentOrders: true }, orderBy: { whenAt: 'asc' } })
          .catch(() => [] as any[]);
      const pendingPayBlock = (pend: any[]): string => {
        if (!pend.length) return '';
        const lines = pend
          .map((a) => {
            const hasProof = (a.paymentOrders || []).some((o: any) => !!o.proofFile);
            const when = AppointmentService.deadlineLabel(new Date(a.whenAt), lang);
            const hold = hasProof
              ? T('comprobante recibido, en revisión', 'comprovante recebido, em análise', 'receipt received, under review')
              : T(`guardada hasta el ${AppointmentService.deadlineLabel(AppointmentService.payDeadline(a.createdAt, a.whenAt), lang)}`, `guardada até ${AppointmentService.deadlineLabel(AppointmentService.payDeadline(a.createdAt, a.whenAt), lang)}`, `held until ${AppointmentService.deadlineLabel(AppointmentService.payDeadline(a.createdAt, a.whenAt), lang)}`);
            return `• 🩺 *${a.doctor?.fullName || ''}* — ${when}\n      ⏳ _${hold}_`;
          })
          .join('\n');
        return T(
          `⏳ *Reservas esperando el pago:*\n${lines}\n_Pagá con el link que te mandé o mandá el comprobante acá. Para liberarla escribí *CANCELAR RESERVA*._\n\n`,
          `⏳ *Reservas aguardando pagamento:*\n${lines}\n_Pague com o link que te enviei ou mande o comprovante aqui. Para liberá-la escreva *CANCELAR RESERVA*._\n\n`,
          `⏳ *Bookings waiting for payment:*\n${lines}\n_Pay with the link I sent you or send the receipt here. To release it, type *CANCEL BOOKING*._\n\n`
        );
      };
      const isCancelBookingCmd = (t: string) =>
        /^(cancelar|cancela|cancel[aá]|anular|anul[aá]|liberar|liber[aá])\s+(la\s+|mi\s+|a\s+|minha\s+)?reserva(s)?$|^cancel\s+(the\s+|my\s+)?(booking|reservation)s?$/.test(norm(t));
      const cancelPendingBookings = async (): Promise<string> => {
        const pend = await pendingPayAppts();
        if (!pend.length) return T('No tenés reservas esperando el pago.', 'Você não tem reservas aguardando pagamento.', "You don't have any bookings waiting for payment.");
        for (const a of pend) await AppointmentService.cancel(a.id, { silent: true }).catch(() => false);
        const names = pend.map((a) => `• ${a.doctor?.fullName || ''} — ${fmtDateFor(new Date(a.whenAt), lang)}`).join('\n');
        return T(`🗑️ Listo, liberé ${pend.length === 1 ? 'la reserva' : 'las reservas'}:\n${names}`, `🗑️ Pronto, liberei ${pend.length === 1 ? 'a reserva' : 'as reservas'}:\n${names}`, `🗑️ Done, I released ${pend.length === 1 ? 'the booking' : 'the bookings'}:\n${names}`);
      };
      const medsMenuText = (rows: Awaited<ReturnType<typeof listMedReminders>>): string =>
        tr(
          `⏰ *Recordatorios de medicación*\n\n` +
            (rows.length
              ? `*Tus medicamentos con horario:*\n${MedicationReminderService.format(rows)}\n\n`
              : `_Todavía no tenés ningún medicamento con horario._\n\n`) +
            `➕ *Para agregar uno*, escribime o mandame un audio con el *nombre, la dosis y el horario*:\n` +
            `• _"Losartán 50 mg a las 8 y a las 20"_\n` +
            `• _"Ibuprofeno cada 8 horas, tomé hace 1 hora"_\n` +
            `• _"Amoxicilina cada 8 horas por 7 días"_\n` +
            `📸 _O mandá la foto de la receta y armo los horarios._\n\n` +
            `🔔 _Te aviso 10 minutos antes y a la hora de cada toma, por WhatsApp y notificación._\n\n` +
            (rows.length
              ? `✏️ *Cambiar:* _"cambiá el horario del 1 a las 9"_ o *editar 1*\n` +
                `🛑 *Parar:* *parar 1* (deja de avisar) · ▶️ *activar 1* · *parar todos*\n` +
                `🗑️ *Borrar:* *borrar 1* (lo saca de la lista)\n` +
                `📆 *Fecha de fin:* _"el 1 hasta el 30/04"_ — al llegar, para solo\n`
              : '') +
            `↩️ *LISTO* para volver al menú`,
          `⏰ *Pohã momandu'a*\n\n` +
            (rows.length ? `${MedicationReminderService.format(rows)}\n\n` : '') +
            `➕ Ehai *réra + dosis + aravo*: _"Losartán 50 mg 8 ha 20"_\n\n_*borrar N* · *LISTO*_`, `⏰ *Lembretes de medicação*\n\n` +
            (rows.length
              ? `*Seus medicamentos com horário:*\n${MedicationReminderService.format(rows)}\n\n`
              : `_Você ainda não tem nenhum medicamento com horário._\n\n`) +
            `➕ *Para adicionar um*, me escreva ou mande um áudio com o *nome, a dose e o horário*:\n` +
            `• _"Losartana 50 mg às 8 e às 20"_\n` +
            `• _"Ibuprofeno de 8 em 8 horas, tomei há 1 hora"_\n` +
            `• _"Amoxicilina de 8 em 8 horas por 7 dias"_\n` +
            `📸 _Ou mande a foto da receita e eu monto os horários._\n\n` +
            `🔔 _Eu te aviso 10 minutos antes e na hora de cada dose, por WhatsApp e notificação._\n\n` +
            (rows.length
              ? `✏️ *Alterar:* _"muda o horário do 1 para as 9"_ ou *editar 1*\n` +
                `🛑 *Pausar:* *parar 1* (para de avisar) · ▶️ *ativar 1* · *parar todos*\n` +
                `🗑️ *Apagar:* *apagar 1* (tira da lista)\n` +
                `📆 *Data de término:* _"o 1 até 30/04"_ — ao chegar, para sozinho\n`
              : '') +
            `↩️ *PRONTO* para voltar ao menu`, `⏰ *Medication reminders*\n\n` +
            (rows.length
              ? `*Your medications with a schedule:*\n${MedicationReminderService.format(rows)}\n\n`
              : `_You don't have any scheduled medications yet._\n\n`) +
            `➕ *To add one*, text me or send a voice note with the *name, dose and time*:\n` +
            `• _"Losartan 50 mg at 8 and at 20"_\n` +
            `• _"Ibuprofen every 8 hours, took it 1 hour ago"_\n` +
            `• _"Amoxicillin every 8 hours for 7 days"_\n` +
            `📸 _Or send a photo of the prescription and I'll set up the times._\n\n` +
            `🔔 _I'll remind you 10 minutes before and at the time of each dose, via WhatsApp and notification._\n\n` +
            (rows.length
              ? `✏️ *Change:* _"change the time of 1 to 9"_ or *edit 1*\n` +
                `🛑 *Stop:* *stop 1* (stops reminding) · ▶️ *activate 1* · *stop all*\n` +
                `🗑️ *Delete:* *delete 1* (removes it from the list)\n` +
                `📆 *End date:* _"1 until 30/04"_ — when it arrives, it stops on its own\n`
              : '') +
            `↩️ *DONE* to go back to the menu`
        );
      const apptsMenuText = (rows: Awaited<ReturnType<typeof listAppointments>>, pend: any[] = []): string =>
        tr(
          `🩺 *Citas y turnos médicos*\n\n` +
            `*[1]* 🩺 *Reservar con un doctor* — elegí la especialidad, mirá los *horarios libres* y sacá tu turno.\n` +
            `      _También podés escribir *DOCTOR* o la especialidad (ej: "necesito un cardiólogo")._\n\n` +
            (rows.length
              ? `*Tus citas pendientes:*\n${MedicationReminderService.format(rows)}\n\n`
              : pend.length ? '' : `_No tenés citas reservadas todavía._\n\n`) +
            pendingPayBlock(pend) +
            `➕ *O agendá un turno tuyo* (solo recordatorio, sin reservar con nuestros doctores): escribime *con quién o de qué es, el día y la hora*:\n` +
            `• _"Cardiólogo el 20/10 a las 10:00"_\n` +
            `• _"Turno con la Dra. López mañana a las 3 de la tarde"_\n` +
            `• _"Dentista el jueves a las 9, avisame 2 horas antes"_\n\n` +
            `🔔 _Te aviso 1 hora antes (o cuando me pidas) y de nuevo 10 minutos antes, por WhatsApp y notificación._\n\n` +
            (rows.length
              ? `✏️ *Cambiar:* _"la cita 1 pasó a las 17"_ o *editar 1*\n` +
                `🛑 *Parar el aviso:* *parar 1* · ▶️ *activar 1* · *parar todos*\n` +
                `🗑️ *Cancelar la cita:* *borrar 1*\n`
              : '') +
            `📆 *Fecha de corte:* _"la cita 1 hasta el 14/10"_ — llegada esa fecha, para solo\n` +
            `_Y cuando pasa el día del turno, el aviso también se corta solo._\n` +
            `↩️ *LISTO* para volver al menú`,
          `🩺 *Turno médico*\n\n` +
            (rows.length ? `${MedicationReminderService.format(rows)}\n\n` : '') +
            `➕ Ehai: _"Cardiólogo 20/10 10:00"_\n\n_*borrar N* · *LISTO*_`, `🩺 *Consultas médicas*\n\n` +
            `*[1]* 🩺 *Agendar com um médico* — escolha a especialidade, veja os *horários livres* e marque sua consulta.\n` +
            `      _Você também pode digitar *DOCTOR* ou a especialidade (ex: "preciso de um cardiologista")._\n\n` +
            (rows.length
              ? `*Suas consultas pendentes:*\n${MedicationReminderService.format(rows)}\n\n`
              : pend.length ? '' : `_Você ainda não tem consultas agendadas._\n\n`) +
            pendingPayBlock(pend) +
            `➕ *Ou anote uma consulta sua* (só lembrete, sem agendar com nossos médicos): me escreva *com quem ou do que é, o dia e a hora*:\n` +
            `• _"Cardiologista dia 20/10 às 10:00"_\n` +
            `• _"Consulta com a Dra. López amanhã às 3 da tarde"_\n` +
            `• _"Dentista na quinta às 9, me avisa 2 horas antes"_\n\n` +
            `🔔 _Eu te aviso 1 hora antes (ou quando você pedir) e de novo 10 minutos antes, por WhatsApp e notificação._\n\n` +
            (rows.length
              ? `✏️ *Alterar:* _"a consulta 1 mudou para as 17"_ ou *editar 1*\n` +
                `🛑 *Pausar o aviso:* *parar 1* · ▶️ *ativar 1* · *parar todos*\n` +
                `🗑️ *Cancelar a consulta:* *apagar 1*\n`
              : '') +
            `📆 *Data limite:* _"a consulta 1 até 14/10"_ — chegada essa data, para sozinho\n` +
            `_E quando passa o dia da consulta, o aviso também para sozinho._\n` +
            `↩️ *PRONTO* para voltar ao menu`, `🩺 *Medical appointments*\n\n` +
            `*[1]* 🩺 *Book with a doctor* — choose the specialty, check the *available times* and book your appointment.\n` +
            `      _You can also type *DOCTOR* or the specialty (e.g. "I need a cardiologist")._\n\n` +
            (rows.length
              ? `*Your upcoming appointments:*\n${MedicationReminderService.format(rows)}\n\n`
              : pend.length ? '' : `_You don't have any appointments booked yet._\n\n`) +
            pendingPayBlock(pend) +
            `➕ *Or add your own appointment* (reminder only, not booked with our doctors): text me *who or what it's for, the day and the time*:\n` +
            `• _"Cardiologist on 20/10 at 10:00"_\n` +
            `• _"Appointment with Dr. López tomorrow at 3 in the afternoon"_\n` +
            `• _"Dentist on Thursday at 9, remind me 2 hours before"_\n\n` +
            `🔔 _I'll remind you 1 hour before (or whenever you ask) and again 10 minutes before, via WhatsApp and notification._\n\n` +
            (rows.length
              ? `✏️ *Change:* _"appointment 1 moved to 17"_ or *edit 1*\n` +
                `🛑 *Stop the reminder:* *stop 1* · ▶️ *activate 1* · *stop all*\n` +
                `🗑️ *Cancel the appointment:* *delete 1*\n`
              : '') +
            `📆 *Cutoff date:* _"appointment 1 until 14/10"_ — once that date arrives, it stops on its own\n` +
            `_And once the appointment day has passed, the reminder stops on its own too._\n` +
            `↩️ *DONE* to go back to the menu`
        );
      /** Submenú al que se vuelve después de guardar / cancelar algo de este tipo. */
      const reminderHome = (kind?: string) => (kind === 'APPOINTMENT' ? 'ACTIVE_APPOINTMENTS' : 'ACTIVE_REMINDER');


      // ---- [9] Descargar documentos (estudios, evaluaciones y recetas) ----
      // Manda los ARCHIVOS reales al chat (uno por mensaje), nunca links: los links de
      // /uploads se abren sin sesión. Solo por WhatsApp — el asistente web (/registro)
      // no verifica que quien escribe sea dueño del número, así que ahí se niega.
      // Tope duro por pedido. Antes eran 30 "los más recientes" y el resto no se
      // mandaba nunca; ahora, arriba de PACK_THRESHOLD archivos, va todo pero
      // empaquetado en ZIP por partes, así que el tope solo frena casos absurdos.
      const DOC_MAX = 500;
      const docKindOf = (name: string, buf: Buffer): { mimetype: string; ext: string; image: boolean } => {
        const ext = (name.split('.').pop() || '').toLowerCase();
        if (buf.subarray(0, 4).toString('latin1') === '%PDF' || ext === 'pdf') return { mimetype: 'application/pdf', ext: 'pdf', image: false };
        if (buf[0] === 0x89 && buf[1] === 0x50) return { mimetype: 'image/png', ext: 'png', image: true };
        if (buf.subarray(8, 12).toString('latin1') === 'WEBP') return { mimetype: 'image/webp', ext: 'webp', image: true };
        if (ext === 'heic' || buf.subarray(4, 12).toString('latin1').startsWith('ftyphei')) return { mimetype: 'image/heic', ext: 'heic', image: false };
        return { mimetype: 'image/jpeg', ext: 'jpg', image: true };
      };
      // Fecha sola guardada como medianoche UTC (cargas desde la web) → se muestra ese
      // mismo día; convertida a Paraguay (UTC-3) caía el día anterior.
      const dateOf = (d: Date | null | undefined, fallback: Date) => {
        const v = d || fallback;
        const dateOnly = v.getUTCHours() === 0 && v.getUTCMinutes() === 0 && v.getUTCSeconds() === 0;
        return v.toLocaleDateString('es-PY', { timeZone: dateOnly ? 'UTC' : config.timezone, day: '2-digit', month: '2-digit', year: 'numeric' });
      };
      const sendDocuments = async (
        scope: 'ALL' | 'STUDIES' | 'PRESCRIPTIONS',
        term = '',
        range: DateRange = ALL_DATES
      ): Promise<BotResponse> => {
        if (msg.channel === 'web') {
          return {
            replyText: tr(
              '🔒 *Por seguridad, tus estudios y recetas solo se envían al WhatsApp registrado en tu cuenta.*\n\nEscribime desde ese WhatsApp y elegí la opción *9*, o entrá a tu panel en la web con tu número y PIN.',
              '🔒 Nde documento oñemondo WhatsApp-pe añoite. Ehai *9* WhatsApp-gui.', '🔒 *Por segurança, seus exames e receitas só são enviados ao WhatsApp cadastrado na sua conta.*\n\nMe escreva desse WhatsApp e escolha a opção *9*, ou acesse seu painel na web com seu número e PIN.', '🔒 *For security, your medical records and prescriptions are only sent to the WhatsApp number registered on your account.*\n\nText me from that WhatsApp and choose option *9*, or log in to your web dashboard with your number and PIN.'
            ),
          };
        }
        const where: any = { userId: user!.id };
        if (scope === 'PRESCRIPTIONS') where.studyType = 'PRESCRIPTION';
        if (scope === 'STUDIES') where.NOT = { studyType: 'PRESCRIPTION' };
        let rows = await prisma.medicalStudy.findMany({ where, orderBy: [{ studyDate: 'desc' }, { createdAt: 'desc' }] });
        // Orden REAL por día, del más viejo al más nuevo. El `orderBy` de la base deja
        // primero los que no tienen `studyDate` (NULLS FIRST en Postgres), así que la
        // lista salía mezclada aunque las fechas estuvieran bien cargadas.
        const stamp = (s: (typeof rows)[number]) => {
          const d = s.studyDate || s.createdAt;
          return (ymdOf(d) ?? 0) * 1e6 + (s.studyDate ? 0 : 1) * 1e5 + (s.createdAt.getTime() % 1e5);
        };
        rows.sort((a, b) => stamp(a) - stamp(b));

        const t = norm(term);
        let notFoundNote = '';
        if (t) {
          // ocrRawText/aiSummary pueden estar cifrados at-rest → se filtra tras descifrar.
          // Tolera tildes y errores de tipeo ("ecografia" ≈ "Ecografía abdominal").
          const hits = rows.filter((s) =>
            [s.title, ZeroKnowledgeSecurity.kmsDecrypt(s.aiSummary), ZeroKnowledgeSecurity.kmsDecrypt(s.ocrRawText)].some(
              (x) => !!x && (norm(x).includes(t) || nameMatches(term, x))
            )
          );
          if (hits.length) rows = hits;
          else if (rows.length) notFoundNote = tr(`🔍 No encontré uno que diga *${term}*, así que te mando todos.\n\n`, `🔍 Ndajuhúi *${term}*.\n\n`, `🔍 Não encontrei nenhum que diga *${term}*, então te mando todos.\n\n`, `🔍 I didn't find one that says *${term}*, so I'm sending you all of them.\n\n`);
        }

        // Filtro por rango de fechas del submenú de descargas.
        const totalAntesDelRango = rows.length;
        rows = rows.filter((s) => inRange(s.studyDate || s.createdAt, range));
        const rangeNote = T(range.fromYmd || range.toYmd ? `📅 _Período: ${range.label}_\n\n` : '', range.fromYmd || range.toYmd ? `📅 _Período: ${range.label}_\n\n` : '', range.fromYmd || range.toYmd ? `📅 _Period: ${range.label}_\n\n` : '');

        const what =
          scope === 'PRESCRIPTIONS' ? tr('recetas', 'receta', 'receitas', 'prescriptions') : scope === 'STUDIES' ? tr('estudios', 'estudio', 'exames', 'medical records') : tr('estudios ni recetas', 'documento', 'exames nem receitas', 'medical records or prescriptions');
        if (!rows.length) {
          const porElRango = totalAntesDelRango > 0 && (range.fromYmd || range.toYmd);
          return {
            replyText: tr(
              porElRango
                ? `📂 No encontré ${what} ${range.label} en tu perfil.\n\n` +
                  `Tenés ${totalAntesDelRango} guardado(s) en otras fechas — pedime *[9]* de nuevo y escribí *TODO* para verlos sin filtro de fecha.`
                : `📂 No encontré ${what}${t ? ` sobre *${term}*` : ''} guardados en tu perfil.\n\n` +
                  `Podés cargarlos con *[2]* Cargar receta o *[3]* Cargar estudio, o mandame la foto o el PDF directo.`,
              `📂 Ndajuhúi ${what}. Emombe'u *[2]* térã *[3]* rupive.`, porElRango
                ? `📂 Não encontrei ${what} ${range.label} no seu perfil.\n\n` +
                  `Você tem ${totalAntesDelRango} salvo(s) em outras datas — me peça *[9]* de novo e digite *TUDO* para ver sem filtro de data.`
                : `📂 Não encontrei ${what}${t ? ` sobre *${term}*` : ''} salvos no seu perfil.\n\n` +
                  `Você pode adicioná-los com *[2]* Adicionar receita ou *[3]* Adicionar exame, ou me mande a foto ou o PDF direto.`, porElRango
                ? `📂 I couldn't find ${what} ${range.label} in your profile.\n\n` +
                  `You have ${totalAntesDelRango} saved on other dates — ask me for *[9]* again and type *EVERYTHING* to see them without a date filter.`
                : `📂 I couldn't find ${what}${t ? ` about *${term}*` : ''} saved in your profile.\n\n` +
                  `You can add them with *[2]* Add prescription or *[3]* Add test result, or send me the photo or PDF directly.`
            ),
          };
        }
        const isRx = (s: (typeof rows)[number]) => s.studyType === 'PRESCRIPTION';
        const toSend = rows.slice(0, DOC_MAX);

        // Se leen TODOS los archivos primero: así se sabe el peso total y se decide
        // si van sueltos o empaquetados, y los que ya no están en disco se avisan.
        type Loaded = { row: (typeof rows)[number]; buf: Buffer; kind: ReturnType<typeof docKindOf>; label: string; safe: string };
        const loaded: Loaded[] = [];
        const missing: string[] = [];
        for (const s of toSend) {
          const name = (s.fileUrl || '').split('/').pop() || '';
          const buf = name ? await StorageService.getFile('medical_studies', name) : null;
          if (!buf || !buf.length) {
            missing.push(s.title);
            continue;
          }
          const kind = docKindOf(name, buf);
          const fecha = dateOf(s.studyDate, s.createdAt);
          loaded.push({
            row: s,
            buf,
            kind,
            label: `${isRx(s) ? '📄 Receta' : '🧪 Estudio'} · ${s.title} · ${fecha}`,
            safe: safeFileName(`${fecha.replace(/\//g, '-')} ${isRx(s) ? 'Receta' : 'Estudio'} ${s.title}`, 80),
          });
        }

        const studies = rows.filter((s) => !isRx(s));
        const rxs = rows.filter(isRx);
        const listBlock = (arr: typeof rows) =>
          T(arr.slice(0, 40).map((s, i) => `${i + 1}. ${s.title} — ${dateOf(s.studyDate, s.createdAt)}`).join('\n') +
          (arr.length > 40 ? `\n… y ${arr.length - 40} más` : ''), arr.slice(0, 40).map((s, i) => `${i + 1}. ${s.title} — ${dateOf(s.studyDate, s.createdAt)}`).join('\n') +
          (arr.length > 40 ? `\n… e mais ${arr.length - 40}` : ''), arr.slice(0, 40).map((s, i) => `${i + 1}. ${s.title} — ${dateOf(s.studyDate, s.createdAt)}`).join('\n') +
          (arr.length > 40 ? `\n… and ${arr.length - 40} more` : ''));
        const header =
          notFoundNote +
          rangeNote +
          `📥 *${tr('Tus documentos médicos', 'Nde documento', 'Seus documentos médicos', 'Your medical documents')}*${t && !notFoundNote ? ` — _${term}_` : ''}\n\n` +
          (studies.length && scope !== 'PRESCRIPTIONS' ? `🧪 *${tr('Estudios y evaluaciones', 'Estudio', 'Exames e avaliações', 'Medical records and evaluations')} (${studies.length}):*\n${listBlock(studies)}\n\n` : '') +
          (rxs.length && scope !== 'STUDIES' ? `📄 *${tr('Recetas', 'Receta', 'Receitas', 'Prescriptions')} (${rxs.length}):*\n${listBlock(rxs)}\n\n` : '');

        if (!loaded.length) {
          return {
            replyText:
              header +
              tr('⚠️ No pude recuperar los archivos. Probá de nuevo en un rato o escribí a soporte.', '⚠️ Ndaikatúi.', '⚠️ Não consegui recuperar os arquivos. Tente de novo daqui a pouco ou fale com o suporte.', '⚠️ I couldn\'t retrieve the files. Try again in a while or contact support.') +
              (missing.length ? tr(`\n\n⚠️ _Faltan en el archivo: ${missing.join(', ')}._`, '', `\n\n⚠️ _Faltam no arquivo: ${missing.join(', ')}._`, `\n\n⚠️ _Missing from the file: ${missing.join(', ')}._`) : ''),
          };
        }

        const missingNote = missing.length
          ? tr(`\n\n⚠️ _No encontré el archivo de: ${missing.join(', ')}. Volvé a cargarlo si lo necesitás._`, '', `\n\n⚠️ _Não encontrei o arquivo de: ${missing.join(', ')}. Envie de novo se precisar._`, `\n\n⚠️ _I couldn't find the file for: ${missing.join(', ')}. Upload it again if you need it._`)
          : '';
        const truncNote =
          rows.length > DOC_MAX ? tr(`\n\n_Tenés ${rows.length}: te mando los ${DOC_MAX} más recientes. Acotá el rango de fechas para ver el resto._`, '', `\n\n_Você tem ${rows.length}: vou te mandar os ${DOC_MAX} mais recentes. Restrinja o intervalo de datas para ver o resto._`, `\n\n_You have ${rows.length}: I'm sending you the ${DOC_MAX} most recent. Narrow the date range to see the rest._`) : '';

        // Muchos archivos (o mucho peso) → ZIP por partes. Mandar 40 adjuntos sueltos
        // no llega entero: WhatsApp corta la tanda y la persona se queda sin saber
        // qué le faltó.
        const totalBytes = loaded.reduce((n, l) => n + l.buf.length, 0);
        if (loaded.length > PACK_THRESHOLD || totalBytes > ZIP_PART_MAX_BYTES) {
          const parts = await buildZipParts(
            loaded.map((l) => ({ name: `${l.safe}.${l.kind.ext}`, buffer: l.buf })),
            safeFileName(`Bio-Pass ${scope === 'PRESCRIPTIONS' ? 'recetas' : scope === 'STUDIES' ? 'estudios' : 'documentos'} ${user!.fullName || ''}`.trim(), 60)
          );
          const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
          return {
            replyText:
              header +
              tr(
                `📦 *Son ${loaded.length} archivos (${mb(totalBytes)}) — te los mando comprimidos en ${parts.length} parte(s).*\n\n` +
                  parts.map((p, i) => `${i + 1}. ${p.filename} — ${p.contains.length} archivo(s), ${mb(p.buffer.length)}`).join('\n') +
                  `\n\n⬇️ _Van uno por mensaje acá abajo. Descargá **todas** las partes y abrí cada ZIP en tu teléfono._`,
                `📦 ${loaded.length} archivo (${mb(totalBytes)}) — ${parts.length} parte.`, `📦 *São ${loaded.length} arquivos (${mb(totalBytes)}) — vou te mandar compactados em ${parts.length} parte(s).*\n\n` +
                  parts.map((p, i) => `${i + 1}. ${p.filename} — ${p.contains.length} arquivo(s), ${mb(p.buffer.length)}`).join('\n') +
                  `\n\n⬇️ _Vão um por mensagem aqui embaixo. Baixe **todas** as partes e abra cada ZIP no seu celular._`, `📦 *That's ${loaded.length} files (${mb(totalBytes)}) — I'm sending them compressed in ${parts.length} part(s).*\n\n` +
                  parts.map((p, i) => `${i + 1}. ${p.filename} — ${p.contains.length} file(s), ${mb(p.buffer.length)}`).join('\n') +
                  `\n\n⬇️ _They're coming one per message below. Download **all** the parts and open each ZIP on your phone._`
              ) +
              truncNote +
              missingNote,
            extraAttachments: parts.map((p) => ({
              buffer: p.buffer,
              mimetype: 'application/zip',
              filename: p.filename,
              caption: p.filename,
              kind: 'document' as const,
            })),
          };
        }

        const attachments: NonNullable<BotResponse['extraAttachments']> = loaded.map((l) => ({
          buffer: l.buf,
          mimetype: l.kind.mimetype,
          filename: `${l.safe}.${l.kind.ext}`,
          caption: l.label,
          kind: l.kind.image ? ('image' as const) : ('document' as const),
        }));
        const footer =
          tr(
            attachments.length === 1
              ? `⬇️ Te lo mando acá abajo. Tocalo para abrirlo o guardarlo en tu teléfono.`
              : `⬇️ Te mando los ${attachments.length} acá abajo, uno por mensaje. Tocá cada uno para abrirlo o guardarlo en tu teléfono.`,
            `⬇️ Amondo ko'ápe.`, attachments.length === 1
              ? `⬇️ Vou te mandar aqui embaixo. Toque nele para abrir ou salvar no seu celular.`
              : `⬇️ Vou te mandar os ${attachments.length} aqui embaixo, um por mensagem. Toque em cada um para abrir ou salvar no seu celular.`, attachments.length === 1
              ? `⬇️ I'm sending it below. Tap it to open it or save it on your phone.`
              : `⬇️ I'm sending the ${attachments.length} below, one per message. Tap each one to open it or save it on your phone.`
          ) +
          truncNote +
          missingNote;
        return { replyText: header + footer, extraAttachments: attachments };
      };
      /** "estudios" / "recetas" / todo, según lo que pidió. */
      const docScopeFrom = (text: string): 'ALL' | 'STUDIES' | 'PRESCRIPTIONS' => {
        const n = norm(text);
        const rx = /\brecetas?\b/.test(n);
        const st = /\b(estudios?|analisis|evaluaci\w*|laboratorio|resultados?|radiograf\w*|ecograf\w*|tomograf\w*|informes?|placas?|examen\w*)\b/.test(n);
        return rx && !st ? 'PRESCRIPTIONS' : st && !rx ? 'STUDIES' : 'ALL';
      };
      /** Término puntual ("el estudio de sangre" → "sangre", "la ecografía" → "ecografía"); vacío si pidió todo. */
      const docTermFrom = (text: string): string => {
        const n = norm(text).replace(/[^\p{L}\p{N}\s]/gu, ' ');
        if (/\b(todos?|todas?|completo|mis\s+documentos)\b/.test(n)) return '';
        const GENERIC = /^(pasame|pasa|mandame|manda|enviame|envia|envieme|mostrame|mostra|dame|traeme|buscame|busca|descargar|descarga|quiero|necesito|podes|podrias|puedes|enviar|mandar|pasar|ver|por|favor|porfa|gracias|estudio|estudios|documento|documentos|receta|recetas|archivo|archivos|medico|medica|medicos|medicas|evaluacion|mis|los|las|del|de|la|el|mi|un|una|sobre|para|que|tengo|me|lo)$/;
        return n.split(/\s+/).filter((w) => w.length >= 3 && !GENERIC.test(w)).join(' ').trim();
      };

      // ---- Submenú de descargas ([9]) ----
      // Antes [9] era una sola cosa ("descargar todos mis documentos") y bajaba
      // estudios y recetas mezclados, sin poder elegir período. Ahora cada tipo de
      // información se descarga por separado y SIEMPRE pidiendo un rango de fechas
      // (o *TODO* si la persona lo quiere completo).
      type DlOpt = 'MEDS' | 'RX' | 'STUDIES' | 'REMINDERS' | 'APPTS' | 'STICKERS' | 'ALL';
      const DL_BY_NUMBER: Record<string, DlOpt> = {
        '1': 'MEDS', '2': 'RX', '3': 'STUDIES', '4': 'REMINDERS', '5': 'APPTS', '6': 'STICKERS', '7': 'ALL',
      };
      // Título de la opción elegida, en el idioma del titular (se usa al pedir las
      // fechas y en el nombre de los archivos que se mandan).
      const DL_LABEL: Record<DlOpt, string> = {
        MEDS: tr('💊 Medicamentos (lo que estás tomando)', '💊 Pohã', '💊 Medicamentos (o que você toma)', '💊 Medication (what you take)'),
        RX: tr('📄 Recetas médicas', '📄 Receta', '📄 Receitas médicas', '📄 Prescriptions'),
        STUDIES: tr('🧪 Estudios / evaluaciones médicas', '🧪 Estudio', '🧪 Exames / avaliações médicas', '🧪 Tests / medical reports'),
        REMINDERS: tr('⏰ Recordatorios de medicación', "⏰ Momandu'a", '⏰ Lembretes de medicação', '⏰ Medication reminders'),
        APPTS: tr('🩺 Citas y turnos médicos', '🩺 Turno', '🩺 Consultas e agendamentos', '🩺 Medical appointments'),
        STICKERS: tr('🏷️ Kit de Stickers (3x3 cm) y QR', '🏷️ Sticker ha QR', '🏷️ Kit de Adesivos (3x3 cm) e QR', '🏷️ Sticker Kit (3x3 cm) and QR'),
        ALL: tr('📥 Todos mis documentos (estudios y recetas)', '📥 Opa documento', '📥 Todos os meus documentos', '📥 All my documents'),
      };
      const downloadMenuText = (): string =>
        tr(
          `📥 *¿Qué querés descargar?*\n\n` +
            `*[1]* 💊 Descargar *medicamento* (lo que estás tomando)\n` +
            `*[2]* 📄 Descargar *receta* médica\n` +
            `*[3]* 🧪 Descargar *estudio* / evaluación médica\n` +
            `*[4]* ⏰ Descargar *recordatorios de medicación* (horarios de tus remedios)\n` +
            `*[5]* 🩺 Descargar *citas y turnos* médicos\n` +
            `*[6]* 🏷️ Descargar *Kit de Stickers* (3x3 cm) y QR\n` +
            `*[7]* 📥 Descargar *todos mis documentos* (estudios y recetas)\n\n` +
            `_Respondé con el número. Después te pido el período de fechas._\n` +
            `↩️ *MENU* para volver.`,
          `📥 *Mba'épa emboguejyse?*\n\n` +
            `*[1]* 💊 Pohã\n*[2]* 📄 Receta\n*[3]* 🧪 Estudio\n*[4]* ⏰ Momandu'a\n*[5]* 🩺 Turno\n*[6]* 🏷️ Sticker ha QR\n*[7]* 📥 Opa documento\n\n_Embohovái papapy reheve._`,
          `📥 *O que você quer baixar?*\n\n` +
            `*[1]* 💊 Baixar *medicamento* (o que você está tomando)\n` +
            `*[2]* 📄 Baixar *receita* médica\n` +
            `*[3]* 🧪 Baixar *exame* / avaliação médica\n` +
            `*[4]* ⏰ Baixar *lembretes de medicação* (horários dos seus remédios)\n` +
            `*[5]* 🩺 Baixar *consultas e agendamentos* médicos\n` +
            `*[6]* 🏷️ Baixar *Kit de Adesivos* (3x3 cm) e QR\n` +
            `*[7]* 📥 Baixar *todos os meus documentos* (exames e receitas)\n\n` +
            `_Responda com o número. Depois eu peço o período de datas._\n` +
            `↩️ *MENU* para voltar.`,
          `📥 *What do you want to download?*\n\n` +
            `*[1]* 💊 Download *medication* (what you're taking)\n` +
            `*[2]* 📄 Download *prescription*\n` +
            `*[3]* 🧪 Download *test* / medical report\n` +
            `*[4]* ⏰ Download *medication reminders* (your dosing times)\n` +
            `*[5]* 🩺 Download *medical appointments*\n` +
            `*[6]* 🏷️ Download *Sticker Kit* (3x3 cm) and QR\n` +
            `*[7]* 📥 Download *all my documents* (tests and prescriptions)\n\n` +
            `_Reply with the number. I'll ask for the date range next._\n` +
            `↩️ *MENU* to go back.`
        );
      const askRangeText = (opt: DlOpt): string =>
        tr(
          `📅 *${DL_LABEL[opt]}*\n\n` +
            `¿De qué fechas lo querés?\n\n` +
            `Escribime el período, por ejemplo:\n` +
            `• *05/01/2021 a 30/04/2021*\n` +
            `• *05 de enero de 2021 a 30 de abril de 2021*\n` +
            `• *último mes* · *últimos 3 meses* · *este año* · *2024*\n\n` +
            `📦 Escribí *TODO* si lo querés completo, sin filtro de fechas.\n` +
            `↩️ *MENU* para volver.`,
          `📅 *${DL_LABEL[opt]}*\n\nMba'e ára guive? Ehai: *05/01/2021 a 30/04/2021* térã *TODO*.\n↩️ *MENU*.`,
          `📅 *${DL_LABEL[opt]}*\n\n` +
            `De que datas você quer?\n\n` +
            `Escreva o período, por exemplo:\n` +
            `• *05/01/2021 a 30/04/2021*\n` +
            `• *5 de janeiro de 2021 a 30 de abril de 2021*\n` +
            `• *último mês* · *últimos 3 meses* · *este ano* · *2024*\n\n` +
            `📦 Escreva *TUDO* se quiser completo, sem filtro de datas.\n` +
            `↩️ *MENU* para voltar.`,
          `📅 *${DL_LABEL[opt]}*\n\n` +
            `Which dates do you want?\n\n` +
            `Type the period, for example:\n` +
            `• *05/01/2021 to 30/04/2021*\n` +
            `• *last month* · *last 3 months* · *this year* · *2024*\n\n` +
            `📦 Type *ALL* if you want everything, with no date filter.\n` +
            `↩️ *MENU* to go back.`
        );

      /** Rango de fechas → texto para el encabezado del PDF. */
      const rangeSubtitle = (range: DateRange) =>
        T(range.fromYmd || range.toYmd ? `Período: ${range.label}` : 'Período: todas las fechas', range.fromYmd || range.toYmd ? `Período: ${range.label}` : 'Período: todas as datas', range.fromYmd || range.toYmd ? `Period: ${range.label}` : 'Period: all dates');

      /** Ejecuta la descarga elegida. */
      const runDownload = async (opt: DlOpt, range: DateRange): Promise<BotResponse> => {
        const userName = user!.fullName || 'Titular Bio-Pass';
        const asDoc = (buffer: Buffer, filename: string, caption: string): BotResponse['extraAttachments'] => [
          { buffer, mimetype: 'application/pdf', filename, caption, kind: 'document' as const },
        ];

        if (opt === 'STICKERS') {
          const org = user!.organizationId ? await prisma.organization.findUnique({ where: { id: user!.organizationId } }) : null;
          const sticker = await QrPdfService.generateStickerPdf({
            emergencyToken: user!.emergencyToken,
            userName,
            bloodType: user!.bloodType || 'O Positivo',
            organizationName: org?.name,
            organizationLogoUrl: org?.logoUrl || undefined,
          });
          return {
            replyText:
              T(`🏷️ *Tu Kit de Emergencia Bio-Pass*\n\n` +
              `🌐 *Tu enlace público:* ${config.publicEmergencyBaseUrl}/${user!.emergencyToken}\n\n` +
              `⬇️ Te mando el PDF de stickers (3x3 cm) acá abajo.\n\n` +
              `💡 _Imprimilo en papel Contact (vinilo adhesivo) resistente al agua y pegalo en tu celular, casco o billetera._`, `🏷️ *Seu Kit de Emergência Bio-Pass*\n\n` +
              `🌐 *Seu link público:* ${config.publicEmergencyBaseUrl}/${user!.emergencyToken}\n\n` +
              `⬇️ Estou te enviando o PDF de adesivos (3x3 cm) aqui embaixo.\n\n` +
              `💡 _Imprima em papel Contact (vinil adesivo) resistente à água e cole no seu celular, capacete ou carteira._`, `🏷️ *Your Bio-Pass Emergency Kit*\n\n` +
              `🌐 *Your public link:* ${config.publicEmergencyBaseUrl}/${user!.emergencyToken}\n\n` +
              `⬇️ I'm sending you the sticker PDF (3x3 cm) below.\n\n` +
              `💡 _Print it on waterproof adhesive vinyl (Contact paper) and stick it on your phone, helmet or wallet._`),
            extraAttachments: asDoc(sticker.pdfBuffer, safeFileName(`Bio-Pass stickers ${userName}`, 60) + '.pdf', T('Kit de stickers 3x3 cm y QR', 'Kit de adesivos 3x3 cm e QR', 'Sticker kit 3x3 cm and QR')),
          };
        }

        if (opt === 'MEDS') {
          // La medicación en curso no es un archivo: se arma un PDF con la lista.
          // `addedAt` marca cuándo entró cada una, y es lo que se filtra por período.
          const all = parseMedications(user!.currentMedications);
          const sel = all.filter((m) => inRange(m.addedAt ? new Date(m.addedAt) : null, range));
          if (!sel.length) {
            return {
              replyText: T(all.length
                ? `💊 No tenés medicamentos cargados ${range.label}.\n\nTenés ${all.length} en total — pedí *[9]* → *[1]* y escribí *TODO* para bajar la lista completa.`
                : `💊 Todavía no tenés medicación cargada.\n\nCargala con *[1]* del menú o mandame la foto de la caja o de la receta.`, all.length
                ? `💊 Você não tem medicamentos cadastrados ${range.label}.\n\nVocê tem ${all.length} no total — peça *[9]* → *[1]* e escreva *TUDO* para baixar a lista completa.`
                : `💊 Você ainda não tem medicação cadastrada.\n\nCadastre com *[1]* do menu ou me envie a foto da caixa ou da receita.`, all.length
                ? `💊 You have no medications loaded ${range.label}.\n\nYou have ${all.length} in total — choose *[9]* → *[1]* and type *EVERYTHING* to download the full list.`
                : `💊 You don't have any medication loaded yet.\n\nAdd it with *[1]* in the menu or send me a photo of the box or the prescription.`),
            };
          }
          const pdf = await buildReportPdf({
            title: T('Medicación en curso', 'Medicação em uso', 'Current medication'),
            userName,
            subtitle: rangeSubtitle(range),
            sections: [
              {
                heading: `Medicamentos (${sel.length})`,
                lines: sel.map((m) => {
                  const bits = [m.dose, m.frequency].filter(Boolean).join(' · ');
                  const desde = m.since ? T(` · desde ${m.since}`, ` · desde ${m.since}`, ` · since ${m.since}`) : '';
                  const alta = T(m.addedAt ? ` · cargado el ${new Date(m.addedAt).toLocaleDateString('es-PY', { timeZone: config.timezone })}` : '', m.addedAt ? ` · cadastrado em ${new Date(m.addedAt).toLocaleDateString('pt-BR', { timeZone: config.timezone })}` : '', m.addedAt ? ` · added on ${new Date(m.addedAt).toLocaleDateString('en-GB', { timeZone: config.timezone })}` : '');
                  return `• ${m.name}${bits ? ` — ${bits}` : ''}${desde}${alta}`;
                }),
              },
            ],
          });
          return {
            replyText: T(`💊 *Tu medicación (${sel.length})* — ${range.label}\n\n⬇️ Te mando el PDF acá abajo.`, `💊 *Sua medicação (${sel.length})* — ${range.label}\n\n⬇️ Estou te enviando o PDF aqui embaixo.`, `💊 *Your medication (${sel.length})* — ${range.label}\n\n⬇️ I'm sending you the PDF below.`),
            extraAttachments: asDoc(pdf, safeFileName(`Bio-Pass medicacion ${userName}`, 60) + '.pdf', T(`Medicación — ${range.label}`, `Medicação — ${range.label}`, `Medication — ${range.label}`)),
          };
        }

        if (opt === 'REMINDERS' || opt === 'APPTS') {
          const appt = opt === 'APPTS';
          const rows = await prisma.medicationReminder.findMany({
            where: appt ? { userId: user!.id, kind: 'APPOINTMENT' } : { userId: user!.id, NOT: { kind: 'APPOINTMENT' } },
            orderBy: appt ? { whenAt: 'asc' } : { createdAt: 'asc' },
            select: { ...reminderSelect, createdAt: true },
          });
          // Citas: por la fecha del turno. Recordatorios: entra el que estuvo VIGENTE
          // en algún momento del período (desde que se creó/empezó hasta que terminó).
          const sel = rows.filter((r) => {
            if (appt) return inRange(r.whenAt, range);
            const desde = ymdOf(r.startsAt || r.createdAt);
            const hasta = ymdOf(r.endsAt);
            if (range.toYmd && desde != null && desde > range.toYmd) return false;
            if (range.fromYmd && hasta != null && hasta < range.fromYmd) return false;
            return true;
          });
          if (!sel.length) {
            return {
              replyText: T(appt
                ? `🩺 No tenés citas ${range.label}.\n\nAgendalas con *[6]* del menú.`
                : `⏰ No tenés recordatorios vigentes ${range.label}.\n\nCargalos con *[5]* del menú.`, appt
                ? `🩺 Você não tem consultas ${range.label}.\n\nAgende com *[6]* do menu.`
                : `⏰ Você não tem lembretes ativos ${range.label}.\n\nCadastre com *[5]* do menu.`, appt
                ? `🩺 You have no appointments ${range.label}.\n\nSchedule them with *[6]* in the menu.`
                : `⏰ You have no active reminders ${range.label}.\n\nAdd them with *[5]* in the menu.`),
            };
          }
          const fmtDay = (d: Date | null | undefined) => (d ? new Date(d).toLocaleDateString('es-PY', { timeZone: config.timezone }) : '—');
          const pdf = await buildReportPdf({
            title: T(appt ? 'Citas y turnos médicos' : 'Recordatorios de medicación', appt ? 'Consultas médicas' : 'Lembretes de medicação', appt ? 'Medical appointments' : 'Medication reminders'),
            userName,
            subtitle: rangeSubtitle(range),
            sections: [
              {
                heading: appt ? T(`Citas (${sel.length})`, `Consultas (${sel.length})`, `Appointments (${sel.length})`) : T(`Recordatorios (${sel.length})`, `Lembretes (${sel.length})`, `Reminders (${sel.length})`),
                lines: sel.map((r) => {
                  if (appt) {
                    const w = r.whenAt
                      ? new Date(r.whenAt).toLocaleString('es-PY', { timeZone: config.timezone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
                      : T('sin fecha', 'sem data', 'no date');
                    return `• ${r.medication} — ${w}${r.active ? '' : T(' (cancelado/pausado)', ' (cancelada/pausada)', ' (cancelled/paused)')}`;
                  }
                  const horas = (() => {
                    try {
                      const arr = JSON.parse(r.times || '[]');
                      return Array.isArray(arr) ? (arr as string[]).join(', ') : '';
                    } catch {
                      return '';
                    }
                  })();
                  const horario = r.scheduleKind === 'INTERVAL' ? T(`cada ${r.intervalHours} h`, `a cada ${r.intervalHours} h`, `every ${r.intervalHours} h`) : horas || T('sin horario', 'sem horário', 'no schedule');
                  const vig = T(`desde ${fmtDay(r.startsAt || r.createdAt)} hasta ${r.endsAt ? fmtDay(r.endsAt) : 'sin fecha de fin'}`, `de ${fmtDay(r.startsAt || r.createdAt)} até ${r.endsAt ? fmtDay(r.endsAt) : 'sem data de término'}`, `from ${fmtDay(r.startsAt || r.createdAt)} to ${r.endsAt ? fmtDay(r.endsAt) : 'no end date'}`);
                  return `• ${r.medication}${r.dose ? ` (${r.dose})` : ''} — ${horario} · ${vig}${r.active ? '' : T(' (pausado)', ' (pausado)', ' (paused)')}`;
                }),
              },
            ],
          });
          const base = T(appt ? 'citas y turnos' : 'recordatorios', appt ? 'consultas' : 'lembretes', appt ? 'appointments' : 'reminders');
          return {
            replyText: T(`${appt ? '🩺' : '⏰'} *${appt ? 'Tus citas' : 'Tus recordatorios'} (${sel.length})* — ${range.label}\n\n⬇️ Te mando el PDF acá abajo.`, `${appt ? '🩺' : '⏰'} *${appt ? 'Suas consultas' : 'Seus lembretes'} (${sel.length})* — ${range.label}\n\n⬇️ Estou te enviando o PDF aqui embaixo.`, `${appt ? '🩺' : '⏰'} *${appt ? 'Your appointments' : 'Your reminders'} (${sel.length})* — ${range.label}\n\n⬇️ I'm sending you the PDF below.`),
            extraAttachments: asDoc(pdf, safeFileName(`Bio-Pass ${base} ${userName}`, 60) + '.pdf', `${appt ? T('Citas', 'Consultas', 'Appointments') : T('Recordatorios', 'Lembretes', 'Reminders')} — ${range.label}`),
          };
        }

        return sendDocuments(opt === 'RX' ? 'PRESCRIPTIONS' : opt === 'STUDIES' ? 'STUDIES' : 'ALL', '', range);
      };

      // =====================================================================
      // INTÉRPRETE DE INTENCIÓN (IA) — ver intent-router.ts.
      // Corre ANTES de las reglas de cada sub-modo: la IA ve el mensaje junto con
      // lo que el bot está esperando y decide si es la respuesta a ese paso o un
      // pedido nuevo ("¿tengo cita pendiente?" en medio de armar un recordatorio).
      // Lo que ejecuta es código determinístico con datos reales de la base. Si la
      // IA no responde, sigue el motor de reglas de siempre.
      // =====================================================================
      // ---- Borrar documentos (estudios / recetas) y quitar medicamentos ----
      const startDeleteDocs = async (): Promise<BotResponse> => {
        const rows = await prisma.medicalStudy.findMany({ where: { userId: user!.id }, orderBy: { createdAt: 'asc' } });
        if (!rows.length) {
          await updateState('ACTIVE_MEMBER', { delDocs: null, delPick: null });
          return { replyText: tr('📂 No tenés estudios ni recetas guardados para borrar.\n\n_Escribí *MENU* para ver las opciones._', '📂 Ndaipóri documento.', '📂 Você não tem exames nem receitas salvos para apagar.\n\n_Digite *MENU* para ver as opções._', '📂 You don\'t have any medical records or prescriptions saved to delete.\n\n_Type *MENU* to see the options._') };
        }
        const shown = rows.slice(0, 60);
        await updateState('ACTIVE_EDIT_DELDOC', { delDocs: shown.map((r) => r.id), delPick: null, rdraft: null });
        const fecha = (r: (typeof rows)[number]) => (r.studyDate || r.createdAt).toLocaleDateString('es-PY', { timeZone: config.timezone });
        return {
          replyText:
            T(tr(`🗑️ *Borrar un estudio o una receta*\n\nEstos son tus documentos guardados:\n\n`, `🗑️ *Emboguete documento*\n\n`, `🗑️ *Apagar um exame ou uma receita*\n\nEstes são seus documentos salvos:\n\n`, `🗑️ *Delete a medical record or a prescription*\n\nThese are your saved documents:\n\n`) +
            shown.map((r, i) => `*${i + 1}.* ${r.studyType === 'PRESCRIPTION' ? '📄' : '🧪'} ${r.title} — ${fecha(r)}`).join('\n') +
            (rows.length > shown.length ? `\n… y ${rows.length - shown.length} más` : '') +
            tr(
              `\n\n👉 Respondé con el *número* del que querés borrar (o varios: _1, 3, 5_). *TODOS* borra todos.\n_Antes de borrar te pido confirmación. Escribí *SALIR* para cancelar._`,
              `\n\n👉 Embohovái papapy reheve. *SALIR* rehejávo.`, `\n\n👉 Responda com o *número* do que você quer apagar (ou vários: _1, 3, 5_). *TODOS* apaga todos.\n_Antes de apagar eu peço confirmação. Digite *SAIR* para cancelar._`, `\n\n👉 Reply with the *number* of the one you want to delete (or several: _1, 3, 5_). *ALL* deletes them all.\n_I'll ask for confirmation before deleting. Type *EXIT* to cancel._`
            ), tr(`🗑️ *Borrar un estudio o una receta*\n\nEstos son tus documentos guardados:\n\n`, `🗑️ *Emboguete documento*\n\n`, `🗑️ *Apagar um exame ou uma receita*\n\nEstes são seus documentos salvos:\n\n`, `🗑️ *Delete a medical record or a prescription*\n\nThese are your saved documents:\n\n`) +
            shown.map((r, i) => `*${i + 1}.* ${r.studyType === 'PRESCRIPTION' ? '📄' : '🧪'} ${r.title} — ${fecha(r)}`).join('\n') +
            (rows.length > shown.length ? `\n… e mais ${rows.length - shown.length}` : '') +
            tr(
              `\n\n👉 Respondé con el *número* del que querés borrar (o varios: _1, 3, 5_). *TODOS* borra todos.\n_Antes de borrar te pido confirmación. Escribí *SALIR* para cancelar._`,
              `\n\n👉 Embohovái papapy reheve. *SALIR* rehejávo.`, `\n\n👉 Responda com o *número* do que você quer apagar (ou vários: _1, 3, 5_). *TODOS* apaga todos.\n_Antes de apagar eu peço confirmação. Digite *SAIR* para cancelar._`, `\n\n👉 Reply with the *number* of the one you want to delete (or several: _1, 3, 5_). *ALL* deletes them all.\n_I'll ask for confirmation before deleting. Type *EXIT* to cancel._`
            ), tr(`🗑️ *Borrar un estudio o una receta*\n\nEstos son tus documentos guardados:\n\n`, `🗑️ *Emboguete documento*\n\n`, `🗑️ *Apagar um exame ou uma receita*\n\nEstes são seus documentos salvos:\n\n`, `🗑️ *Delete a medical record or a prescription*\n\nThese are your saved documents:\n\n`) +
            shown.map((r, i) => `*${i + 1}.* ${r.studyType === 'PRESCRIPTION' ? '📄' : '🧪'} ${r.title} — ${fecha(r)}`).join('\n') +
            (rows.length > shown.length ? `\n… and ${rows.length - shown.length} more` : '') +
            tr(
              `\n\n👉 Respondé con el *número* del que querés borrar (o varios: _1, 3, 5_). *TODOS* borra todos.\n_Antes de borrar te pido confirmación. Escribí *SALIR* para cancelar._`,
              `\n\n👉 Embohovái papapy reheve. *SALIR* rehejávo.`, `\n\n👉 Responda com o *número* do que você quer apagar (ou vários: _1, 3, 5_). *TODOS* apaga todos.\n_Antes de apagar eu peço confirmação. Digite *SAIR* para cancelar._`, `\n\n👉 Reply with the *number* of the one you want to delete (or several: _1, 3, 5_). *ALL* deletes them all.\n_I'll ask for confirmation before deleting. Type *EXIT* to cancel._`
            )),
        };
      };
      const startDeleteMeds = async (): Promise<BotResponse> => {
        if (!meds.length) {
          await updateState('ACTIVE_MEMBER', {});
          return { replyText: tr('💊 No tenés medicamentos cargados en tu lista.\n\n_Escribí *MENU* para ver las opciones._', '💊 Ndaipóri pohã.', '💊 Você não tem medicamentos cadastrados na sua lista.\n\n_Digite *MENU* para ver as opções._', '💊 You don\'t have any medications on your list.\n\n_Type *MENU* to see the options._') };
        }
        await updateState('ACTIVE_EDIT_DELMED', { rdraft: null });
        return {
          replyText:
            tr(`💊 *Quitar un medicamento de tu lista*\n\n`, `💊 *Eipe'a pohã*\n\n`, `💊 *Tirar um medicamento da sua lista*\n\n`, `💊 *Remove a medication from your list*\n\n`) +
            meds.map((m, i) => `*${i + 1}.* ${m.name}${m.dose ? ` — ${m.dose}` : ''}${m.frequency ? ` · ${m.frequency}` : ''}`).join('\n') +
            tr(`\n\n👉 Respondé con el *número* (o varios: _1, 3_) o el nombre del que ya no tomás.\n_Escribí *SALIR* para cancelar._`, `\n\n👉 Embohovái papapy reheve.`, `\n\n👉 Responda com o *número* (ou vários: _1, 3_) ou o nome do que você não toma mais.\n_Digite *SAIR* para cancelar._`, `\n\n👉 Reply with the *number* (or several: _1, 3_) or the name of the one you no longer take.\n_Type *EXIT* to cancel._`),
        };
      };
      /** Números elegidos de una lista ("2", "1, 3 y 5", "todos"). */
      const pickNumbers = (text: string, max: number): number[] => {
        const t = norm(text);
        if (/^(todos?|todas?|todo|all)$/.test(t) || /\b(borr\w*|elimin\w*|quit\w*|sac\w*) todos?\b/.test(t)) return Array.from({ length: max }, (_, i) => i);
        const out: number[] = [];
        for (const m of t.match(/\d+/g) || []) {
          const n = Number(m);
          if (n >= 1 && n <= max && !out.includes(n - 1)) out.push(n - 1);
        }
        return out;
      };
      const DEL_VERB = /\b(borr\w*|elimin\w*|quit\w*|sac\w*|descart\w*)\b/;
      const lcn = norm(cleanText);
      if (!msg.mediaBuffer && !msg.routed && !subMode.startsWith('ACTIVE_REMIND_') && subMode !== 'ACTIVE_CONFIRM_DELETE' && DEL_VERB.test(lcn) && lcn.split(/\s+/).length <= 12) {
        if (/\b(estudios?|recetas?|documentos?|archivos?|analisis|radiograf\w*|ecograf\w*|tomograf\w*|fotos?)\b/.test(lcn) && !/\b(recordatorios?|alarmas?|turnos?|citas?)\b/.test(lcn)) {
          return startDeleteDocs();
        }
        if (/\bcontacto\b/.test(lcn)) {
          await updateState('ACTIVE_EDIT_CONTACT', {});
          return {
            replyText: tr(
              `👥 El contacto de emergencia no se puede dejar vacío: es a quien se avisa si escanean tu QR.\n\n👉 Mandame el *nombre y teléfono* del nuevo contacto y reemplazo el actual.\n_Ejemplo: "María López 0981123456"_\n\n_Escribí *SALIR* para cancelar._`,
              `👥 Emondo téra ha teléfono pyahu.`, `👥 O contato de emergência não pode ficar vazio: é quem é avisado se escanearem seu QR.\n\n👉 Me mande o *nome e telefone* do novo contato e eu substituo o atual.\n_Exemplo: "María López 0981123456"_\n\n_Digite *SAIR* para cancelar._`, `👥 The emergency contact can't be left empty: it's who gets notified if someone scans your QR.\n\n👉 Send me the *name and phone number* of the new contact and I'll replace the current one.\n_Example: "María López 0981123456"_\n\n_Type *EXIT* to cancel._`
            ),
          };
        }
        if (/\b(un|algun|mis?|los?|el) (medicament\w*|remedios?|pastillas?)\b/.test(lcn) && !meds.some((m) => lcn.includes(norm(m.name)))) {
          return startDeleteMeds();
        }
      }

      // ---- Pagos, renovación y promo: pedidos directos, valen en cualquier sub-modo ----
      // Foto/PDF con un texto que dice que es el comprobante del pago.
      if (msg.mediaBuffer && /\b(comprobante|pago|pague|transferencia|transferi|alias|recibo|deposito|renovacion)\b/.test(norm(cleanText))) {
        return receiveProof(msg.mediaBuffer, msg.mediaFilename, msg.mediaMimeType);
      }
      if (!msg.mediaBuffer && !msg.routed && isPromoRequest(cleanText)) {
        const code = await ReferralService.codeFor(user.id);
        const st = await ReferralService.stats(user.id);
        return {
          replyText: tr(
            `🎁 *Traé un cliente y ganá 1 mes gratis*\n\n` +
              `Por cada persona que se suma a Bio-Pass con tu código y activa su cuenta, te regalamos *1 mes* de servicio. No hay tope: más invitados, más meses.\n\n` +
              `🔑 *Tu código:* ${code}\n` +
              `🔗 *Tu link para compartir:*\n${ReferralService.inviteLink(code)}\n\n` +
              `_Reenviá ese link: abre el chat de Bio-Pass con tu código ya escrito._\n\n` +
              `📊 Invitados: *${st.invited}* · Meses ganados: *${st.rewarded}*`,
            `🎁 *Eru peteĩ cliente ha egana 1 mes gratis*\n\n🔑 *Nde código:* ${code}\n🔗 ${ReferralService.inviteLink(code)}\n\n📊 ${st.invited} · ${st.rewarded}`,
            `🎁 *Traga um cliente e ganhe 1 mês grátis*\n\n` +
              `Para cada pessoa que entrar no Bio-Pass com seu código e ativar a conta, você ganha *1 mês* de serviço.\n\n` +
              `🔑 *Seu código:* ${code}\n🔗 *Seu link:*\n${ReferralService.inviteLink(code)}\n\n` +
              `📊 Convidados: *${st.invited}* · Meses ganhos: *${st.rewarded}*`,
            `🎁 *Bring a customer, get 1 month free*\n\n` +
              `For every person who joins Bio-Pass with your code and activates their account, you get *1 free month*.\n\n` +
              `🔑 *Your code:* ${code}\n🔗 *Your link:*\n${ReferralService.inviteLink(code)}\n\n` +
              `📊 Invited: *${st.invited}* · Months earned: *${st.rewarded}*`
          ),
        };
      }
      if (!msg.mediaBuffer && !msg.routed && isRenewRequest(cleanText)) {
        const sub = await PaymentService.currentSubscription(user.id);
        const hasta = sub ? sub.expiryDate.toLocaleDateString('es-PY', { timeZone: config.timezone }) : '';
        const vencido = !!sub && sub.expiryDate < new Date();
        return renewalInfo(
          tr(
            (sub
              ? vencido
                ? `⚠️ *Tu Bio-Pass venció el ${hasta}.*`
                : `📅 *Tu Bio-Pass está vigente hasta el ${hasta}.*`
              : `💳 *Renovación de tu Bio-Pass*`) + `\nPodés renovar cuando quieras: el nuevo período se suma al que ya tenés, no perdés días.`,
            `📅 *Ne Bio-Pass: ${hasta}.*`,
            (sub ? (vencido ? `⚠️ *Seu Bio-Pass venceu em ${hasta}.*` : `📅 *Seu Bio-Pass é válido até ${hasta}.*`) : `💳 *Renovação do seu Bio-Pass*`) +
              `\nVocê pode renovar quando quiser: o novo período é somado ao atual.`,
            (sub ? (vencido ? `⚠️ *Your Bio-Pass expired on ${hasta}.*` : `📅 *Your Bio-Pass is valid until ${hasta}.*`) : `💳 *Renew your Bio-Pass*`) +
              `\nYou can renew any time: the new period is added to your current one.`
          )
        );
      }

      const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
      // Sub-modos sin datos a medio cargar: si la persona pide otra cosa, se sale solo.
      const SOFT_MODES = new Set(['ACTIVE_MEMBER', 'ACTIVE_REMINDER', 'ACTIVE_APPOINTMENTS', 'ACTIVE_UPLOAD_MED', 'ACTIVE_UPLOAD_RX', 'ACTIVE_UPLOAD_STUDY', 'ACTIVE_EDIT_MENU', 'ACTIVE_FREE_UPDATE', 'ACTIVE_DOWNLOAD_MENU', 'ACTIVE_DOWNLOAD_RANGE', 'ACTIVE_DOC_SPECIALTY', 'ACTIVE_DOC_PICK', 'ACTIVE_DOC_DAY', 'ACTIVE_DOC_SLOT', 'ACTIVE_DOC_CONFIRM']);
      const hardPending = !SOFT_MODES.has(subMode);
      const pendingNote = (): string =>
        hardPending
          ? `\n\n_${tr(
              `(Tenés algo a medias: ${lowerFirst(pendingStepLabel(subMode, lang))}. Respondé para seguir, o escribí *CANCELAR* para dejarlo.)`,
              `(Oĩ mba'e rejapo mbyte: ${lowerFirst(pendingStepLabel(subMode, lang))}. Ehai *CANCELAR* rehejávo.)`, `(Você tem algo pela metade: ${lowerFirst(pendingStepLabel(subMode, lang))}. Responda para continuar, ou digite *CANCELAR* para deixar para lá.)`, `(You have something unfinished: ${lowerFirst(pendingStepLabel(subMode, lang))}. Reply to continue, or type *CANCEL* to drop it.)`
            )}_`
          : '';
      const leaveSoftMode = async () => {
        if (!hardPending && subMode !== 'ACTIVE_MEMBER') await updateState('ACTIVE_MEMBER', { rdraft: null, _timeoutPromptShown: false });
      };
      const redispatch = async (toState: string, body: string): Promise<BotResponse> => {
        await updateState(toState, { rdraft: null, pendingUpload: null, pendingDelete: null, _timeoutPromptShown: false });
        return BotStateMachine.handleMessage({ ...msg, body, routed: true });
      };
      // Lista del CONTEXTO actual, con la misma numeración que la persona ve en pantalla:
      // en [5] solo medicación, en [6] solo citas; en el resto, medicación y después citas.
      const listForUser = async () => {
        if (subMode === 'ACTIVE_REMINDER') return listMedReminders();
        if (subMode === 'ACTIVE_APPOINTMENTS') return listAppointments();
        const [m, a] = await Promise.all([listMedReminders(), listAppointments()]);
        return [...m, ...a];
      };

      // Confirmación de un borrado pedido en lenguaje natural ("borrá el turno del Dr. X").
      if (state === 'ACTIVE_CONFIRM_DELETE' && !msg.mediaBuffer) {
        const pd = getTempData().pendingDelete as { ids: string[]; label: string; kind?: string } | undefined;
        if (pd?.ids?.length && isAffirmative(cleanText)) {
          await AppointmentService.cancelForReminders(pd.ids);
          const { count } = await prisma.medicationReminder.deleteMany({ where: { userId: user.id, id: { in: pd.ids } } });
          await updateState(reminderHome(pd.kind), { pendingDelete: null, rdraft: null });
          const rest = pd.kind === 'APPOINTMENT' ? await listAppointments() : pd.kind === 'MED' ? await listMedReminders() : await listForUser();
          return {
            replyText:
              `🗑️ ${count ? tr(`Listo, borré ${pd.label}.`, `Oĩma, aipe'a ${pd.label}.`, `Pronto, apaguei ${pd.label}.`, `Done, I deleted ${pd.label}.`) : tr('Ya no estaba guardado.', 'Ndaipóri.', 'Já não estava salvo.', 'It was no longer saved.')}\n\n` +
              (rest.length ? `⏰ *${tr('Te quedan', 'Opyta', 'Você ainda tem', 'You still have')}:*\n${MedicationReminderService.format(rest)}` : tr('_No te quedan recordatorios ni turnos._', "_Ndaipóri momandu'a._", '_Você não tem mais lembretes nem consultas._', '_You have no reminders or appointments left._')),
          };
        }
        await updateState('ACTIVE_MEMBER', { pendingDelete: null });
        if (!pd?.ids?.length || isNegative(cleanText) || isAck(cleanText)) {
          return { replyText: tr('👍 No borré nada.', "👍 Nda'ipe'ái mba'eve.", '👍 Não apaguei nada.', '👍 I didn\'t delete anything.') };
        }
        // Otra cosa → se procesa como mensaje nuevo desde el menú.
        return BotStateMachine.handleMessage({ ...msg, routed: false });
      }

      // ====== Reserva de turno con un DOCTOR del catálogo (ACTIVE_DOC_*) ======
      // Flujo determinístico (sin IA): especialidad → doctor → día → hora → confirmar.
      // Los horarios se calculan del `schedule` del doctor (slots libres). Al confirmar
      // se crea la reserva (AppointmentService.book): si el doctor cobra, queda esperando
      // el pago; si no, confirma al instante y le avisa al doctor por WhatsApp.
      const DOC_TZ = 'America/Asuncion';
      const docDraft = (): any => getTempData().docdraft || {};
      const dayKeyLabel = (key: string): string =>
        new Date(`${key}T12:00:00-03:00`).toLocaleDateString(localeFor(currentLang()), { timeZone: DOC_TZ, weekday: 'long', day: '2-digit', month: '2-digit' });
      const nextDaysWithSlots = async (doctor: any, count = 8): Promise<string[]> => {
        const out: string[] = [];
        const base = new Date();
        for (let i = 0; i < 28 && out.length < count; i++) {
          const key = new Date(base.getTime() + i * 86400_000).toLocaleDateString('en-CA', { timeZone: DOC_TZ });
          const slots = await DoctorService.freeSlots(doctor, key, base);
          if (slots.length) out.push(key);
        }
        return out;
      };
      const showSlots = async (doctorId: string, dateKey: string): Promise<BotResponse> => {
        const doctor: any = await prisma.doctor.findUnique({ where: { id: doctorId } });
        if (!doctor) { await leaveSoftMode(); return { replyText: tr('Ese doctor ya no está disponible. Escribí *MENU*.', 'Ndaipóri. Ehai *MENU*.', 'Esse médico não está mais disponível. Digite *MENU*.', 'That doctor is no longer available. Type *MENU*.') }; }
        const slots = await DoctorService.freeSlots(doctor, dateKey);
        if (!slots.length) return showDays(doctorId);
        await updateState('ACTIVE_DOC_SLOT', { docdraft: { ...docDraft(), doctorId, dateKey, slots } });
        return { replyText: T(`📅 *${dayKeyLabel(dateKey)}*\n\n🕒 *Elegí la hora:*\n\n${slots.map((s, i) => `*${i + 1}.* 🕒 ${s}`).join('   ')}\n\n_Respondé con el número, o *CANCELAR*._`, `📅 *${dayKeyLabel(dateKey)}*\n\n🕒 *Escolha o horário:*\n\n${slots.map((s, i) => `*${i + 1}.* 🕒 ${s}`).join('   ')}\n\n_Responda com o número, ou *CANCELAR*._`, `📅 *${dayKeyLabel(dateKey)}*\n\n🕒 *Choose a time:*\n\n${slots.map((s, i) => `*${i + 1}.* 🕒 ${s}`).join('   ')}\n\n_Reply with the number, or *CANCEL*._`) };
      };
      const showDays = async (doctorId: string, fresh = false): Promise<BotResponse> => {
        const doctor: any = await prisma.doctor.findUnique({ where: { id: doctorId } });
        if (!doctor || !doctor.active) { await leaveSoftMode(); return { replyText: tr('Ese doctor ya no está disponible. Escribí *MENU*.', 'Ndaipóri. Ehai *MENU*.', 'Esse médico não está mais disponível. Digite *MENU*.', 'That doctor is no longer available. Type *MENU*.') }; }
        const days = await nextDaysWithSlots(doctor);
        if (!days.length) { await leaveSoftMode(); return { replyText: tr(`🩺 *${doctor.fullName}* no tiene horarios libres en los próximos días. Escribí *MENU*.`, '🩺 Ndaipóri hóra. Ehai *MENU*.', `🩺 *${doctor.fullName}* não tem horários livres nos próximos dias. Digite *MENU*.`, `🩺 *${doctor.fullName}* has no available times in the coming days. Type *MENU*.`) }; }
        await updateState('ACTIVE_DOC_DAY', { docdraft: { ...(fresh ? {} : docDraft()), doctorId, dayKeys: days } });
        const head = `🩺 *${doctor.fullName}*\n💵 ${DoctorService.formatMoney(doctor.consultationCost, doctor.currency)}\n\n`;
        return { replyText: T(`${head}📅 *¿Qué día querés el turno?*\n\n${days.map((k, i) => `*${i + 1}.* 📅 ${dayKeyLabel(k)}`).join('\n')}\n\n_Respondé con el número, o *CANCELAR*._`, `${head}📅 *Que dia você quer a consulta?*\n\n${days.map((k, i) => `*${i + 1}.* 📅 ${dayKeyLabel(k)}`).join('\n')}\n\n_Responda com o número, ou *CANCELAR*._`, `${head}📅 *What day would you like the appointment?*\n\n${days.map((k, i) => `*${i + 1}.* 📅 ${dayKeyLabel(k)}`).join('\n')}\n\n_Reply with the number, or *CANCEL*._`) };
      };
      const startBooking = async (root: string | null): Promise<BotResponse> => {
        const docs = await DoctorService.findBySpecialty(root);
        if (!docs.length) {
          await leaveSoftMode();
          return { replyText: tr(root ? '🩺 Por ahora no tengo doctores de esa especialidad. Escribí *MENU* para ver otras opciones.' : '🩺 Todavía no hay doctores disponibles para reservar. Escribí *MENU*.', '🩺 Ndaipóri doctor. Ehai *MENU*.', root ? '🩺 Por enquanto não tenho médicos dessa especialidade. Digite *MENU* para ver outras opções.' : '🩺 Ainda não há médicos disponíveis para agendar. Digite *MENU*.', root ? '🩺 I don\'t have any doctors in that specialty for now. Type *MENU* to see other options.' : '🩺 There are no doctors available to book yet. Type *MENU*.') };
        }
        if (docs.length === 1) return showDays(docs[0].id, true);
        await updateState('ACTIVE_DOC_PICK', { docdraft: { root, doctorIds: docs.map((d) => d.id) } });
        const lines = docs
          .map((d, i) => `*${i + 1}.* 🩺 *${d.fullName}*\n      ${DoctorService.parseSpecialties(d.specialties).join(', ') || '—'}\n      💵 ${DoctorService.formatMoney(d.consultationCost, d.currency)} · 🕒 ${DoctorService.formatSchedule(d.schedule)}`)
          .join('\n\n');
        return { replyText: T(`🩺 *Elegí un profesional:*\n\n${lines}\n\n_Respondé con el número, o *CANCELAR*._`, `🩺 *Escolha um profissional:*\n\n${lines}\n\n_Responda com o número, ou *CANCELAR*._`, `🩺 *Choose a professional:*\n\n${lines}\n\n_Reply with the number, or *CANCEL*._`) };
      };

      if (subMode === 'ACTIVE_DOC_PICK' || subMode === 'ACTIVE_DOC_DAY' || subMode === 'ACTIVE_DOC_SLOT' || subMode === 'ACTIVE_DOC_CONFIRM') {
        const dd = docDraft();
        const clean = cleanText.trim();
        if (/^(cancelar|cancel|salir|sair|exit|menu|men[uú]|0|volver|listo)$/i.test(norm(clean))) {
          await updateState('ACTIVE_MEMBER', { docdraft: null });
          // "menu" = quiere ver el menú: se lo mostramos de una (antes solo
          // decía "cancelé la reserva" y había que escribir MENU otra vez).
          if (/^(menu|men[uú]|0)$/i.test(norm(clean))) return BotStateMachine.handleMessage({ ...msg, body: 'menu', routed: true });
          return { replyText: tr('👍 Listo, cancelé la reserva.', '👍 Oĩma.', '👍 Pronto, cancelei a reserva.', '👍 Done, I canceled the booking.') };
        }
        const n = parseInt(clean, 10);
        if (subMode === 'ACTIVE_DOC_PICK') {
          const ids: string[] = dd.doctorIds || [];
          if (!(n >= 1 && n <= ids.length)) return { replyText: tr('Respondé con el *número* del doctor de la lista (o *CANCELAR*).', 'Ehai papapy.', 'Responda com o *número* do médico da lista (ou *CANCELAR*).', 'Reply with the doctor\'s *number* from the list (or *CANCEL*).') };
          return showDays(ids[n - 1]);
        }
        if (subMode === 'ACTIVE_DOC_DAY') {
          const keys: string[] = dd.dayKeys || [];
          if (!(n >= 1 && n <= keys.length)) return { replyText: tr('Respondé con el *número* del día (o *CANCELAR*).', 'Ehai papapy.', 'Responda com o *número* do dia (ou *CANCELAR*).', 'Reply with the *number* of the day (or *CANCEL*).') };
          return showSlots(dd.doctorId, keys[n - 1]);
        }
        if (subMode === 'ACTIVE_DOC_SLOT') {
          const slots: string[] = dd.slots || [];
          if (!(n >= 1 && n <= slots.length)) return { replyText: tr('Respondé con el *número* del horario (o *CANCELAR*).', 'Ehai papapy.', 'Responda com o *número* do horário (ou *CANCELAR*).', 'Reply with the *number* of the time slot (or *CANCEL*).') };
          const hhmm = slots[n - 1];
          const whenAt = MedicationReminderService.localDateTime(dd.dateKey, hhmm);
          const doctor: any = await prisma.doctor.findUnique({ where: { id: dd.doctorId } });
          await updateState('ACTIVE_DOC_CONFIRM', { docdraft: { ...dd, hhmm, whenIso: whenAt?.toISOString() } });
          const pays = doctor?.consultationCost && doctor.consultationCost > 0;
          const payNote = pays
            ? tr(`\n\n💵 La consulta cuesta *${DoctorService.formatMoney(doctor.consultationCost, doctor.currency)}*. Al confirmar te paso cómo pagar — la reserva queda firme cuando entra el pago.`, '', `\n\n💵 A consulta custa *${DoctorService.formatMoney(doctor.consultationCost, doctor.currency)}*. Ao confirmar eu te passo como pagar — a reserva fica garantida quando o pagamento entrar.`, `\n\n💵 The appointment costs *${DoctorService.formatMoney(doctor.consultationCost, doctor.currency)}*. Once you confirm, I'll tell you how to pay — the booking is secured once the payment comes through.`)
            : '';
          return { replyText: T(`📋 *Confirmá tu reserva:*\n\n🩺 *${doctor?.fullName}*\n📅 ${dayKeyLabel(dd.dateKey)}\n🕒 ${hhmm}${payNote}\n\n*[1]* Sí, reservar   *[2]* No`, `📋 *Confirme sua reserva:*\n\n🩺 *${doctor?.fullName}*\n📅 ${dayKeyLabel(dd.dateKey)}\n🕒 ${hhmm}${payNote}\n\n*[1]* Sim, reservar   *[2]* Não`, `📋 *Confirm your booking:*\n\n🩺 *${doctor?.fullName}*\n📅 ${dayKeyLabel(dd.dateKey)}\n🕒 ${hhmm}${payNote}\n\n*[1]* Yes, book   *[2]* No`) };
        }
        // ACTIVE_DOC_CONFIRM
        // Antes cualquier cosa distinta de "1/si/ok/dale…" CANCELABA en silencio
        // ("yes", "sí, reservar" —el texto del propio botón—, "confirmo").
        const nc = norm(clean);
        const yesBook = /^(1|s[ií]|sim|yes|y|yep|yeah|ok|okay|dale|listo|claro|perfecto|confirm\w*|reserv\w*|agend\w*|book\w*)\b/.test(nc) || isAffirmative(clean);
        const noBook = /^(2|no|nao|não|nop|nope)\b/.test(nc) || isNegative(clean);
        if (noBook && !yesBook) {
          await updateState('ACTIVE_MEMBER', { docdraft: null });
          return { replyText: tr('👍 Listo, no reservé nada.', '👍 Oĩma.', '👍 Pronto, não agendei nada.', '👍 Done, I didn\'t book anything.') };
        }
        if (!yesBook) {
          return { replyText: tr('¿Confirmo la reserva? Respondé *1* (sí, reservar) o *2* (no).', 'Ehai *1* (héẽ) térã *2* (nahániri).', 'Confirmo a reserva? Responda *1* (sim, agendar) ou *2* (não).', 'Shall I book it? Reply *1* (yes, book) or *2* (no).') };
        }
        const whenAt = dd.whenIso ? new Date(dd.whenIso) : MedicationReminderService.localDateTime(dd.dateKey, dd.hhmm);
        if (!whenAt || isNaN(whenAt.getTime())) {
          await updateState('ACTIVE_MEMBER', { docdraft: null });
          return { replyText: tr('Hubo un problema con la fecha. Probá de nuevo desde *MENU*.', 'Oĩ problema. Ehai *MENU*.', 'Houve um problema com a data. Tente de novo pelo *MENU*.', 'There was a problem with the date. Try again from *MENU*.') };
        }
        const res = await AppointmentService.book({
          doctorId: dd.doctorId, userId: user.id, patientName: user.fullName || 'Paciente', patientPhone: user.phoneNumber, whenAt, source: 'BOT',
        });
        await updateState('ACTIVE_MEMBER', { docdraft: null });
        if ('error' in res) return { replyText: `⚠️ ${res.error}` };
        const doctor: any = await prisma.doctor.findUnique({ where: { id: dd.doctorId } });
        const whenLabel = T(`${dayKeyLabel(dd.dateKey)} a las ${dd.hhmm}`, `${dayKeyLabel(dd.dateKey)} às ${dd.hhmm}`, `${dayKeyLabel(dd.dateKey)} at ${dd.hhmm}`);
        if (res.needsPayment && res.payText) {
          const dl = AppointmentService.deadlineLabel(AppointmentService.payDeadline(new Date(), whenAt));
          const holdNote = T(`\n\n⌛ Te guardo el horario hasta el *${dl}*. Si no recibimos el pago, se libera.`, `\n\n⌛ Guardo o horário até *${dl}*. Se não recebermos o pagamento, ele é liberado.`, `\n\n⌛ I'll hold the slot until *${dl}*. If we don't receive the payment, it's released.`);
          return { replyText: T(`🩺 *Reserva creada* con *${doctor?.fullName}* para el ${whenLabel}.\n\n⚠️ *Queda confirmada cuando pagues la consulta:*\n\n${res.payText}`, `🩺 *Reserva criada* com *${doctor?.fullName}* para ${whenLabel}.\n\n⚠️ *Ela fica confirmada quando você pagar a consulta:*\n\n${res.payText}`, `🩺 *Booking created* with *${doctor?.fullName}* for ${whenLabel}.\n\n⚠️ *It will be confirmed once you pay for the consultation:*\n\n${res.payText}`) + holdNote };
        }
        if (res.needsPayment) {
          // La cita quedó PENDIENTE de pago pero no se pudo armar el cobro: antes
          // caía en "✅ Turno confirmado… Ya avisé al doctor" (falso).
          return { replyText: T(`🩺 *Reserva creada* con *${doctor?.fullName}* para el ${whenLabel}, *pendiente de pago*.\n\n⚠️ No pude generar el link de pago ahora. Escribí *SOPORTE* y te ayudamos a pagarla.`, `🩺 *Reserva criada* com *${doctor?.fullName}* para ${whenLabel}, *pendente de pagamento*.\n\n⚠️ Não consegui gerar o link de pagamento agora. Escreva *SUPORTE* e te ajudamos.`, `🩺 *Booking created* with *${doctor?.fullName}* for ${whenLabel}, *pending payment*.\n\n⚠️ I couldn't create the payment link right now. Type *SUPPORT* and we'll help you pay.`) };
        }
        return { replyText: T(`✅ *Turno confirmado* con *${doctor?.fullName}*\n📅 ${whenLabel}\n\n🔔 Te voy a recordar antes de la cita. Ya avisé al doctor.`, `✅ *Consulta confirmada* com *${doctor?.fullName}*\n📅 ${whenLabel}\n\n🔔 Vou te lembrar antes da consulta. Já avisei o médico.`, `✅ *Appointment confirmed* with *${doctor?.fullName}*\n📅 ${whenLabel}\n\n🔔 I'll remind you before the appointment. I've already notified the doctor.`) };
      }

      // Saludo suelto ("hola", "buenas tardes"): sin IA. Con algo a medias, se lo
      // recuerda; si no, menú.
      if (!msg.mediaBuffer && isSmallTalk(cleanText) && !/graci|aguyj|obrigad|valeu|thank|thx/.test(norm(cleanText)) && !['ACTIVE_REMIND_CONFIRM', 'ACTIVE_RX_CONFIRM'].includes(subMode)) {
        if (hardPending) return { replyText: `👋 ${tr('¡Hola!', "Mba'éichapa!", 'Olá!', 'Hi!')}` + pendingNote() };
        await leaveSoftMode();
        return { replyText: activeMenu() };
      }

      // "gracias" / "ok" sueltos: sin IA (respuesta inmediata), sin tocar el paso pendiente.
      if (!msg.mediaBuffer && subMode !== 'ACTIVE_REMIND_CONFIRM' && subMode !== 'ACTIVE_RX_CONFIRM' && /graci|aguyj|obrigad|valeu|thank|thx/.test(norm(cleanText)) && isAck(cleanText)) {
        return {
          replyText:
            tr('¡De nada! 🙂', "Ndaipóri mba'eve! 🙂", 'De nada! 🙂', 'You\'re welcome! 🙂') +
            (hardPending ? pendingNote() : `\n_${tr('Cualquier cosa, escribime o mandame un audio.', 'Ehai chéve rehejávo.', 'Qualquer coisa, me escreva ou mande um áudio.', 'If you need anything, text me or send a voice note.')}_`),
        };
      }

      // Respuesta corta a una pregunta pendiente ("dale", "nada", "cada 8 horas",
      // "1 comprimido", "Losartán", un email) → directo al paso, sin IA: es
      // instantáneo y no hay riesgo de que se lea como otro pedido y se pierda el borrador.
      const shortStepAnswer =
        hardPending &&
        cleanText.split(/\s+/).length <= 3 &&
        !/[?¿]/.test(cleanText) &&
        !/\b(cita|turno|consulta|recordatorio|borr\w*|elimin\w*|cancel\w*|sal[ií]r?|menu|perfil|error|olvid\w*|equivoqu\w*|tengo|hay|ayuda|soporte)\b/.test(norm(cleanText));

      // El submenú de descargas se contesta con un número (1-7) o con un período
      // ("05/01/2021 a 30/04/2021", "último mes", "TODO"). Eso es la respuesta al
      // paso, no un pedido nuevo: mandarlo al intérprete hacía que una fecha se
      // leyera como el día de un turno y la descarga nunca llegara.
      const downloadStepAnswer =
        subMode === 'ACTIVE_EDIT_DELDOC' ||
        subMode === 'ACTIVE_EDIT_DELMED' ||
        (subMode === 'ACTIVE_DOWNLOAD_MENU' && /^[1-7]$/.test(cleanText.trim())) ||
        (subMode === 'ACTIVE_DOWNLOAD_RANGE' && !!parseDateRange(cleanText)) ||
        // Misma razón en la vigencia de un recordatorio ("del 01/10 al 31/10" son
        // 4 palabras, así que no entraba en el atajo de respuesta corta).
        (subMode === 'ACTIVE_REMIND_RANGE' &&
          (!!parseDateRange(cleanText) || !!parseTreatmentEnd(cleanText) || /^(siempre|permanente|indefinido)/.test(norm(cleanText))));

      // Arranque del flujo de reserva con doctor del catálogo. Se dispara solo si hay
      // doctores cargados y el pedido nombra una especialidad conocida ("necesito un
      // cardiólogo", "quiero reservar con un dentista") o es la palabra suelta
      // DOCTOR / RESERVAR. Si nombran un médico que NO está en el catálogo (sin
      // especialidad reconocida), no se toca: lo maneja el flujo de turno libre de siempre.
      // "¿Cómo funciona la reserva de turno?" → EXPLICAR (no iniciar el flujo pidiendo fecha/hora).
      if (!hardPending && !msg.mediaBuffer && cleanText && wantsHowToReserve(norm(cleanText))) {
        await leaveSoftMode();
        return { replyText: comoReservarText() };
      }

      // "¿Qué especialidades hay?" / "pasame los doctores" → listar el catálogo (antes de la IA).
      if (!hardPending && !msg.mediaBuffer && cleanText) {
        const mode = catalogListMode(norm(cleanText));
        if (mode) {
          const catalog = await doctorCatalogText(mode);
          if (catalog) { await leaveSoftMode(); return { replyText: catalog }; }
        }
      }

      if (!hardPending && !msg.mediaBuffer && cleanText) {
        const lo = norm(cleanText);
        // Desde el submenú [6] Citas y turnos, "1" = reservar con un doctor del catálogo.
        if (subMode === 'ACTIVE_APPOINTMENTS' && cleanText.trim() === '1') {
          const docs0 = await DoctorService.findBySpecialty(null);
          if (docs0.length) { await leaveSoftMode(); return startBooking(null); }
        }
        const bareKeyword = /^(doctor|doctores|reservar|reserva)$/i.test(cleanText.trim());
        const wantsBooking =
          bareKeyword ||
          /\b(reservar|reservame|reservar\s+con|sacar\s+(un\s+)?turno|turno\s+con|cita\s+con|consulta\s+con|agendar\s+con|quiero\s+(un|una)\s+(turno|cita|consulta)|necesito\s+(un|una|ver)|busco\s+un|ver\s+a\s+un)\b/.test(lo);
        if (wantsBooking) {
          const root = DoctorService.matchSpecialty(cleanText);
          if (root || bareKeyword) {
            const docs = await DoctorService.findBySpecialty(root);
            if (docs.length) {
              await leaveSoftMode();
              return startBooking(root);
            }
          }
        }
      }

      if (!msg.routed && !msg.mediaBuffer && cleanText && !shortStepAnswer && !downloadStepAnswer) {
        const ctxRows = await listForUser();
        const stepKey = Object.keys(REMIND_STATE).find((k) => REMIND_STATE[k] === subMode);
        const ctxDraft: Partial<ReminderDraft> = getTempData().rdraft || {};
        const stepDesc = (() => {
          switch (subMode) {
            case 'ACTIVE_MEMBER':
              return 'Menú principal, sin ninguna pregunta pendiente. Opciones: [1] cargar medicamento [2] cargar receta [3] cargar estudio [4] ver perfil médico [5] recordatorios de medicación [6] citas y turnos médicos [7] stickers y QR [8] modificar datos [9] descargar todos mis documentos (estudios y recetas) [10] soporte.';
            case 'ACTIVE_REMINDER':
              return 'Opción [5] RECORDATORIOS DE MEDICACIÓN (ya le mostró su lista de medicamentos con horario). Puede dictar un medicamento nuevo con su horario, o "borrar N", "pausar N", "activar N", "editar N" sobre esa lista. Las citas médicas son otra opción ([6]), pero si igual pide agendar una cita, es CREATE_APPOINTMENT.';
            case 'ACTIVE_APPOINTMENTS':
              return 'Opción [6] CITAS Y TURNOS MÉDICOS (ya le mostró su lista de citas pendientes). Puede dictar una cita nueva (con quién o de qué, día y hora), o "borrar N", "editar N" sobre esa lista. Un nombre suelto de especialidad o doctor ("cardiólogo", "Dra. López") es CREATE_APPOINTMENT.';
            case 'ACTIVE_REMIND_CONFIRM':
              return `Pregunta pendiente: confirmar si guarda este recordatorio — [1] Sí, guardar / [2] No.\n${MedicationReminderService.describeDraft(ctxDraft)}`;
            case 'ACTIVE_REMIND_EDIT_PICK':
              return 'Editando un recordatorio: pregunta qué campo cambiar (responde con un número).';
            case 'ACTIVE_UPLOAD_MED':
              return 'Cargar medicamento: espera una foto del medicamento o que escriba nombre + dosis + frecuencia (ej: "Losartán 50 mg 1 vez al día").';
            case 'ACTIVE_UPLOAD_RX':
              return 'Cargar receta: espera la foto o PDF de la receta.';
            case 'ACTIVE_UPLOAD_STUDY':
              return 'Cargar estudio: espera la foto o PDF del estudio.';
            case 'ACTIVE_RX_CONFIRM':
              return 'Pregunta pendiente: ¿agrega los medicamentos leídos de la receta a su medicación actual? [1] Sí / [2] No.';
            case 'ACTIVE_ASK_CATEGORY':
              return 'Mandó uno o más archivos. Pregunta pendiente: ¿son [1] medicamentos, [2] recetas, [3] estudios o [4] un comprobante de pago? (o que fue un error). Decir qué son es ANSWER_CURRENT_STEP.';
            case 'ACTIVE_LINK_PHONE':
              return 'Pregunta pendiente: que escriba su número de teléfono completo con código de país.';
            case 'ACTIVE_EDIT_MENU':
              return 'Menú de modificar datos: [1] contacto de emergencia [2] correo [3] dirección [4] alergias [5] condiciones médicas [6] nombre o cédula [7] grupo sanguíneo [8] otro cambio. Si dice qué dato cambiar, es ANSWER_CURRENT_STEP.';
            case 'ACTIVE_FREE_UPDATE':
              return 'Espera que diga qué dato de su perfil quiere cambiar y el valor nuevo (eso es ANSWER_CURRENT_STEP).';
            default:
              if (stepKey) return `Armando un recordatorio. Pregunta pendiente: "${remindQuestion(stepKey, ctxDraft)}"\nBorrador: ${MedicationReminderService.describeDraft(ctxDraft)}`;
              return `Modificando datos del perfil: ${pendingStepLabel(subMode, lang)} (si manda el dato nuevo, es ANSWER_CURRENT_STEP).`;
          }
        })();
        // "¿a qué hora me toca la metformina?" — pregunta que nombra un medicamento que
        // tiene registrado: se contesta directo, sin IA (el modelo la mandó al perfil).
        {
          const nt = norm(cleanText);
          const askedMed = ctxRows.find((r) => r.kind !== 'APPOINTMENT' && nameMatches(cleanText, r.medication));
          if (
            askedMed &&
            (/[?¿]/.test(cleanText) || /\b(a que hora|cuando|me toca|tengo que tomar|debo tomar|horario)\b/.test(nt)) &&
            !/\b(cambi\w*|modific\w*|borr\w*|elimin\w*|paus\w*|activ\w*|ya no|ya tome|tome|agreg\w*|carg\w*|record\w*|avis\w*|cada \d|a las \d)\b/.test(nt)
          ) {
            await leaveSoftMode();
            return { replyText: (await MedicationReminderService.medicationOverviewText(user.id, askedMed.medication)) + pendingNote() };
          }
        }
        const ctxList = MedicationReminderService.format(ctxRows).split('\n').filter(Boolean);
        const itRaw = await IntentRouter.interpret(cleanText, { step: stepDesc, reminders: ctxList });
        const it = itRaw ? refineInterpretation(itRaw, cleanText, { inUploadMed: subMode === 'ACTIVE_UPLOAD_MED' }) : null;

        if (it) {
          switch (it.intent) {
            case 'QUERY_APPOINTMENTS': {
              await leaveSoftMode();
              return { replyText: (await MedicationReminderService.upcomingAppointmentsText(user.id, it.dateFilter)) + pendingNote() };
            }
            case 'QUERY_REMINDERS': {
              await leaveSoftMode();
              // "¿a qué hora me toca la metformina?" → solo ese medicamento, no todo.
              const namedMed = ctxRows.find((r) => r.kind !== 'APPOINTMENT' && (nameMatches(it.med.name || '', r.medication) || nameMatches(cleanText, r.medication)));
              if (namedMed && !/\b(citas?|turnos?|consultas?)\b/.test(norm(cleanText))) {
                return { replyText: (await MedicationReminderService.medicationOverviewText(user.id, namedMed.medication)) + pendingNote() };
              }
              if (!ctxRows.length) {
                return { replyText: tr('_No tenés medicamentos con horario ni citas guardadas. Decime qué querés agendar._', "_Ndaipóri momandu'a._", '_Você não tem medicamentos com horário nem consultas salvas. Me diga o que quer agendar._', '_You don\'t have any scheduled medications or saved appointments. Tell me what you want to schedule._') + pendingNote() };
              }
              // Lista numerada (la misma numeración que usan "borrar N" y la IA) +
              // el detalle de medicación y de citas.
              const hasMeds = ctxRows.some((r) => r.kind !== 'APPOINTMENT');
              const hasAppts = ctxRows.some((r) => r.kind === 'APPOINTMENT');
              return {
                replyText:
                  `⏰ *${tr('Todo lo que tenés registrado', "Nde momandu'a", 'Tudo o que você tem registrado', 'Everything you have on record')}:*\n\n${MedicationReminderService.format(ctxRows)}` +
                  (hasMeds ? `\n\n———\n${await MedicationReminderService.medicationOverviewText(user.id, null, { onlyNext: true })}` : '') +
                  (hasAppts ? `\n\n———\n${await MedicationReminderService.upcomingAppointmentsText(user.id)}` : '') +
                  `\n\n_${tr('Para borrar uno decime cuál (ej: "borrá el 2"). Para agregar, dictámelo.', 'Ehai "borrar N" rehe\'ávo.', 'Para apagar um, me diga qual (ex: "apaga o 2"). Para adicionar, é só ditar.', 'To delete one, tell me which (e.g. "delete number 2"). To add one, just dictate it.')}_` +
                  pendingNote(),
              };
            }
            case 'QUERY_MEDS': {
              await leaveSoftMode();
              const namedMed2 = ctxRows.find((r) => r.kind !== 'APPOINTMENT' && (nameMatches(it.med.name || '', r.medication) || nameMatches(cleanText, r.medication)));
              return { replyText: (await MedicationReminderService.medicationOverviewText(user.id, namedMed2 ? namedMed2.medication : null)) + pendingNote() };
            }
            case 'DOWNLOAD_DOCUMENTS':
            case 'FIND_DOCUMENT': {
              await leaveSoftMode();
              const term = it.intent === 'FIND_DOCUMENT' ? docTermFrom(cleanText) : '';
              const res = await sendDocuments(docScopeFrom(cleanText), term);
              return { ...res, replyText: res.replyText + pendingNote() };
            }
            case 'MARK_TAKEN':
            case 'STOP_MED': {
              // "ya no tomo la metformina" y tiene recordatorio → también se ofrece dejar de avisar.
              if (it.intent === 'STOP_MED' && !hardPending) {
                const hits = ctxRows.filter((r) => r.kind !== 'APPOINTMENT' && (nameMatches(it.med.name || it.target.name || '', r.medication) || nameMatches(cleanText, r.medication)));
                if (hits.length) {
                  const { list: newMeds, removed } = removeMedication(meds, hits[0].medication);
                  if (removed.length) await persistMeds(newMeds);
                  const label = hits.map((h) => `*${h.medication}*`).join(', ');
                  await updateState('ACTIVE_CONFIRM_DELETE', { pendingDelete: { ids: hits.map((h) => h.id), label, kind: 'MED' }, rdraft: null });
                  return { replyText: `💊 ${tr(`Anotado que ya no tomás ${label}.`, `Oñeanota.`, `Anotado que você não toma mais ${label}.`, `Noted that you no longer take ${label}.`)}

🗑️ ${tr('¿Borro también su recordatorio para que no te avise más?', "¿Aipe'a avei momandu'a?", 'Apago também o lembrete dele para não te avisar mais?', 'Should I also delete its reminder so it stops notifying you?')}

*[1]* ${tr('Sí, borrar', 'Heẽ', 'Sim, apagar', 'Yes, delete')}   *[2]* ${tr('No', 'Nahániri', 'Não', 'No')}` };
                }
              }
              if (hardPending) break; // el sub-flujo guiado ya contesta consultas sin perder el borrador
              return redispatch('ACTIVE_MEMBER', cleanText);
            }
            case 'CREATE_APPOINTMENT': {
              const a = it.appointment;
              const nowD = new Date();
              const d: Partial<ReminderDraft> = {
                kind: 'APPOINTMENT',
                medication: a.description ? a.description.charAt(0).toLocaleUpperCase('es') + a.description.slice(1) : 'Consulta médica',
                ...(a.leadMinutes ? { leadMinutes: a.leadMinutes } : {}),
              };
              let pastWarning = false;
              const pyNow = nowInParaguay(nowD);
              if (a.date && a.time) {
                const w = MedicationReminderService.localDateTime(a.date, a.time);
                if (w && w.getTime() > nowD.getTime()) d.whenAt = w.toISOString();
                else pastWarning = true;
              } else if (a.time) {
                const todayAt = MedicationReminderService.localDateTime(pyNow.today, a.time);
                const w = todayAt && todayAt.getTime() > nowD.getTime() ? todayAt : MedicationReminderService.localDateTime(pyNow.tomorrow, a.time);
                if (w) d.whenAt = w.toISOString();
              } else if (a.date) {
                if (a.date >= pyNow.today) d.whenPendingDate = a.date;
                else pastWarning = true;
              }
              if (!d.whenAt && d.whenPendingDate) {
                await updateState('ACTIVE_REMIND_WHEN', { rdraft: d, _timeoutPromptShown: false });
                const [, mo, dd] = d.whenPendingDate.split('-');
                return { replyText: `🩺 *${d.medication}*\n📅 ${tr(`Anotado el *${dd}/${mo}*. ¿A qué hora es?`, `*${dd}/${mo}*. Mba'e aravópa?`, `Anotado o dia *${dd}/${mo}*. A que horas é?`, `Got it, *${dd}/${mo}*. What time is it?`)} _(ej: "14:30", "3 de la tarde")_` };
              }
              const res = await advanceRemind(d);
              return pastWarning
                ? { ...res, replyText: tr('⚠️ Esa fecha y hora ya pasó.\n\n', '⚠️ Upe ára ohasáma.\n\n', '⚠️ Essa data e hora já passaram.\n\n', '⚠️ That date and time has already passed.\n\n') + res.replyText }
                : res;
            }
            case 'CREATE_MED_REMINDER': {
              const m = it.med;
              const d: Partial<ReminderDraft> = { kind: 'MED', leadMinutes: 10, dose: m.dose ?? null };
              if (m.name) d.medication = m.name;
              if (m.times.length) {
                d.scheduleKind = 'CLOCK';
                d.times = m.times;
              } else if (m.intervalHours) {
                d.scheduleKind = 'INTERVAL';
                d.intervalHours = m.intervalHours;
                d.times = [];
                if (m.lastTakenMinutesAgo !== null) d.anchorAt = new Date(Date.now() - m.lastTakenMinutesAgo * 60_000).toISOString();
              }
              if (m.durationDays) d.endsAt = new Date(Date.now() + m.durationDays * 86_400_000).toISOString();
              return advanceRemind(d);
            }
            case 'DELETE_REMINDER':
            case 'PAUSE_REMINDER':
            case 'RESUME_REMINDER':
            case 'EDIT_REMINDER': {
              const tg = it.target;
              const verb =
                it.intent === 'DELETE_REMINDER'
                  ? tr('borrar', "mbogue", 'apagar', 'delete')
                  : it.intent === 'PAUSE_REMINDER'
                    ? tr('pausar', 'mopyta', 'pausar', 'pause')
                    : it.intent === 'RESUME_REMINDER'
                      ? tr('reactivar', 'myendy jey', 'reativar', 'reactivate')
                      : tr('cambiar', 'moambue', 'alterar', 'change');
              const cmd = it.intent === 'DELETE_REMINDER' ? 'borrar' : it.intent === 'PAUSE_REMINDER' ? 'pausar' : it.intent === 'RESUME_REMINDER' ? 'activar' : 'editar';
              let picked = ctxRows;
              if (tg.scope === 'MEDS') picked = ctxRows.filter((r) => r.kind !== 'APPOINTMENT');
              else if (tg.scope === 'APPOINTMENTS') picked = ctxRows.filter((r) => r.kind === 'APPOINTMENT');
              else if (tg.scope !== 'ALL' || it.intent === 'EDIT_REMINDER') {
                if (tg.index && ctxRows[tg.index - 1]) picked = [ctxRows[tg.index - 1]];
                else {
                  // Por el nombre que dio la IA, y si no, por las palabras del mensaje.
                  picked = tg.name ? ctxRows.filter((r) => nameMatches(tg.name!, r.medication)) : [];
                  if (!picked.length) picked = ctxRows.filter((r) => nameMatches(cleanText, r.medication));
                  // "borrá el turno" / "cambiá la cita" sin nombre reconocible y hay UNO solo → ese.
                  if (!picked.length && /\b(turno|cita|consulta)\b/.test(norm(cleanText))) {
                    const appts = ctxRows.filter((r) => r.kind === 'APPOINTMENT');
                    if (appts.length === 1) picked = appts;
                  }
                }
              }
              const listHome = subMode === 'ACTIVE_APPOINTMENTS' || subMode === 'ACTIVE_REMINDER' ? subMode : ctxRows.every((r) => r.kind === 'APPOINTMENT') ? 'ACTIVE_APPOINTMENTS' : 'ACTIVE_REMINDER';
              if (!picked.length) {
                await updateState(listHome, { rdraft: null });
                return {
                  replyText: ctxRows.length
                    ? `${tr(`😕 No encontré cuál querés ${verb}. Estos son los que tenés:`, '😕 Ndajuhúi. Kóva nde momandu\'a:', `😕 Não encontrei qual você quer ${verb}. Estes são os que você tem:`, `😕 I couldn't find which one you want to ${verb}. Here are the ones you have:`)}\n\n${MedicationReminderService.format(ctxRows)}\n\n_${tr(`Escribí "${cmd} N" con el número.`, `Ehai "${cmd} N".`, `Escreva "${cmd} N" com o número.`, `Type "${cmd} N" with the number.`)}_`
                    : tr('No tenés recordatorios ni turnos guardados.', "Ndaipóri momandu'a.", 'Você não tem lembretes nem consultas salvos.', 'You don\'t have any saved reminders or appointments.'),
                };
              }
              if (picked.length > 1 && (!tg.scope || it.intent === 'EDIT_REMINDER')) {
                await updateState(listHome, { rdraft: null });
                const idxs = picked.map((p) => ctxRows.indexOf(p) + 1);
                return {
                  replyText: `${tr(`Encontré varios. ¿Cuál querés ${verb}?`, 'Heta ajuhu. Mávapa?', `Encontrei vários. Qual você quer ${verb}?`, `I found several. Which one do you want to ${verb}?`)}\n\n${MedicationReminderService.format(ctxRows).split('\n').filter((_, i) => idxs.includes(i + 1)).join('\n')}\n\n_${tr(`Escribí "${cmd} N" con el número.`, `Ehai "${cmd} N".`, `Escreva "${cmd} N" com o número.`, `Type "${cmd} N" with the number.`)}_`,
                };
              }

              if (it.intent === 'PAUSE_REMINDER' || it.intent === 'RESUME_REMINDER') {
                const on = it.intent === 'RESUME_REMINDER';
                await prisma.medicationReminder.updateMany({ where: { userId: user.id, id: { in: picked.map((p) => p.id) } }, data: { active: on, ...(on ? { lastSentSlot: null } : {}) } });
                await updateState(reminderHome(picked[0].kind), { rdraft: null });
                const rest = picked[0].kind === 'APPOINTMENT' ? await listAppointments() : await listMedReminders();
                return {
                  replyText:
                    (on
                      ? tr(`🔔 Listo, vuelvo a avisarte de ${picked.map((p) => `*${p.medication}*`).join(', ')}.`, `🔔 Oĩma.`, `🔔 Pronto, volto a te avisar de ${picked.map((p) => `*${p.medication}*`).join(', ')}.`, `🔔 Done, I'll remind you again about ${picked.map((p) => `*${p.medication}*`).join(', ')}.`)
                      : tr(`🔕 Listo, pausé los avisos de ${picked.map((p) => `*${p.medication}*`).join(', ')}. Queda guardado; para volver a activarlo decime "activá ${picked[0].medication}".`, `🔕 Oĩma.`, `🔕 Pronto, pausei os avisos de ${picked.map((p) => `*${p.medication}*`).join(', ')}. Continua salvo; para reativar, me diga "ative ${picked[0].medication}".`, `🔕 Done, I paused the alerts for ${picked.map((p) => `*${p.medication}*`).join(', ')}. It stays saved; to turn it back on, tell me "activate ${picked[0].medication}".`)) +
                    `\n\n${MedicationReminderService.format(rest)}`,
                };
              }

              if (it.intent === 'EDIT_REMINDER') {
                const row = await prisma.medicationReminder.findUnique({ where: { id: picked[0].id } });
                if (!row) break;
                const d: Partial<ReminderDraft> = {
                  id: row.id,
                  kind: (row.kind as 'MED' | 'APPOINTMENT') || 'MED',
                  medication: row.medication,
                  dose: row.dose,
                  scheduleKind: (row.scheduleKind as 'CLOCK' | 'INTERVAL' | undefined) || undefined,
                  times: row.times ? JSON.parse(row.times) : [],
                  intervalHours: row.intervalHours ?? undefined,
                  anchorAt: row.anchorAt ? new Date(row.anchorAt).toISOString() : undefined,
                  whenAt: row.whenAt ? new Date(row.whenAt).toISOString() : undefined,
                  leadMinutes: row.leadMinutes,
                  endsAt: row.endsAt ? new Date(row.endsAt).toISOString() : undefined,
                };
                let changed = false;
                if (d.kind === 'APPOINTMENT') {
                  const a = it.appointment;
                  if (a.date || a.time) {
                    const orig = row.whenAt ? new Date(row.whenAt) : new Date();
                    const dateKey = a.date || orig.toLocaleDateString('en-CA', { timeZone: config.timezone });
                    const hhmm = a.time || orig.toLocaleTimeString('en-GB', { timeZone: config.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
                    const w = MedicationReminderService.localDateTime(dateKey, hhmm);
                    if (w && w.getTime() > Date.now()) {
                      d.whenAt = w.toISOString();
                      changed = true;
                    }
                  }
                  if (a.leadMinutes) {
                    d.leadMinutes = a.leadMinutes;
                    changed = true;
                  }
                } else {
                  const m = it.med;
                  if (m.times.length) {
                    d.scheduleKind = 'CLOCK';
                    d.times = m.times;
                    d.intervalHours = undefined;
                    changed = true;
                  } else if (m.intervalHours) {
                    d.scheduleKind = 'INTERVAL';
                    d.intervalHours = m.intervalHours;
                    d.times = [];
                    if (m.lastTakenMinutesAgo !== null) d.anchorAt = new Date(Date.now() - m.lastTakenMinutesAgo * 60_000).toISOString();
                    changed = true;
                  }
                  if (m.dose) {
                    d.dose = m.dose;
                    changed = true;
                  }
                  if (m.durationDays) {
                    d.endsAt = new Date(Date.now() + m.durationDays * 86_400_000).toISOString();
                    changed = true;
                  }
                }
                // La IA a veces no extrae la hora nueva ("cambiá el horario de X a las 22"):
                // se la saca del texto con el parser de siempre.
                if (!changed && d.kind === 'APPOINTMENT') {
                  const w = MedicationReminderService.resolveWhen(cleanText);
                  if (w.whenAt && w.whenAt.getTime() > Date.now()) {
                    d.whenAt = w.whenAt.toISOString();
                    changed = true;
                  }
                } else if (!changed && /\b(a\s+las?\s+\d|\d{1,2}[:h.]\d{2}|\d{1,2}\s*hs\b)/.test(norm(cleanText))) {
                  const tms = parseTimesLoose(cleanText.replace(/^.*?\b(a\s+las?)\b/i, 'a las'));
                  if (tms.length) {
                    d.scheduleKind = 'CLOCK';
                    d.times = tms;
                    d.intervalHours = undefined;
                    changed = true;
                  }
                }
                if (!changed) {
                  await updateState('ACTIVE_REMIND_EDIT_PICK', { rdraft: d });
                  const opts =
                    d.kind === 'APPOINTMENT'
                      ? '*[1]* Nombre/motivo\n*[2]* Fecha y hora\n*[3]* Anticipación del aviso\n*[4]* Desde / hasta cuándo avisar'
                      : d.scheduleKind === 'INTERVAL'
                        ? '*[1]* Nombre\n*[2]* Cada cuánto\n*[3]* Última toma\n*[4]* Dosis\n*[5]* Desde / hasta cuándo avisar'
                        : '*[1]* Nombre\n*[2]* Horarios\n*[3]* Dosis\n*[4]* Desde / hasta cuándo avisar';
                  return { replyText: `✏️ *Editando:* ${MedicationReminderService.describeDraft(d)}\n\n¿Qué querés cambiar?\n${opts}\n\n_O decímelo directo (ej: "a las 9 y a las 21"). *CANCELAR* para dejarlo como está._` };
                }
                await updateState('ACTIVE_REMIND_CONFIRM', { rdraft: d });
                return {
                  replyText: `✏️ *${tr('Confirmá el cambio', 'Emoneĩ pe moambue', 'Confirme a alteração', 'Confirm the change')}:*\n\n${MedicationReminderService.describeDraft(d)}\n\n*[1]* ${tr('Sí, guardar', 'Heẽ', 'Sim, salvar', 'Yes, save')}   *[2]* ${tr('No', 'Nahániri', 'Não', 'No')}`,
                };
              }

              const label = picked.length === 1 ? `*${picked[0].medication}*` : tr(`${picked.length} recordatorios/turnos`, `${picked.length} momandu'a`, `${picked.length} lembretes/consultas`, `${picked.length} reminders/appointments`);
              const delKind = picked.every((p) => p.kind === 'APPOINTMENT') ? 'APPOINTMENT' : picked.every((p) => p.kind !== 'APPOINTMENT') ? 'MED' : undefined;
              await updateState('ACTIVE_CONFIRM_DELETE', { pendingDelete: { ids: picked.map((p) => p.id), label, kind: delKind }, rdraft: null });
              return {
                replyText:
                  `🗑️ ${tr(`¿Borro ${label}?`, `¿Aipe'a ${label}?`, `Apago ${label}?`, `Delete ${label}?`)}\n` +
                  (picked.length > 1 ? `\n${MedicationReminderService.format(picked)}\n` : '') +
                  `\n*[1]* ${tr('Sí, borrar', "Heẽ", 'Sim, apagar', 'Yes, delete')}   *[2]* ${tr('No', 'Nahániri', 'Não', 'No')}`,
              };
            }
            case 'CANCEL': {
              await updateState('ACTIVE_MEMBER', { rdraft: null, pendingUpload: null, pendingRxMeds: null, pendingDelete: null, _timeoutPromptShown: false });
              return {
                replyText:
                  (subMode === 'ACTIVE_MEMBER' ? '👍 ' + tr('Dale.', 'Néi.', 'Combinado.', 'Sure.') : '👍 ' + tr('Listo, lo dejé — no guardé nada.', "Oĩma, nda'aguardái mba'eve.", 'Pronto, deixei pra lá — não salvei nada.', 'Okay, I dropped it — nothing was saved.')) +
                  `\n\n_${tr('¿Qué más necesitás? Decímelo directamente, mandame un audio, o escribí *MENU*.', 'Mba\'e reikotevẽ? Ehai *MENU*.', 'Do que mais você precisa? Me diga diretamente, me mande um áudio, ou escreva *MENU*.', 'What else do you need? Just tell me, send me a voice message, or type *MENU*.')}_`,
              };
            }
            case 'THANKS':
              return {
                replyText:
                  tr('¡De nada! 🙂', "Ndaipóri mba'eve! 🙂", 'De nada! 🙂', 'You\'re welcome! 🙂') +
                  (hardPending ? pendingNote() : `\n_${tr('Cualquier cosa, escribime o mandame un audio.', 'Ehai chéve rehejávo.', 'Qualquer coisa, me escreva ou me mande um áudio.', 'Anything else, just write to me or send me a voice message.')}_`),
              };
            case 'GREETING':
              if (hardPending) {
                return { replyText: `👋 ${tr('¡Hola!', "Mba'éichapa!", 'Olá!', 'Hi!')}` + pendingNote() };
              }
              await leaveSoftMode();
              return { replyText: activeMenu() };
            case 'MENU':
              await updateState('ACTIVE_MEMBER', { rdraft: null, pendingUpload: null, pendingDelete: null, _timeoutPromptShown: false });
              return { replyText: activeMenu() };
            case 'VIEW_PROFILE':
              return redispatch('ACTIVE_MEMBER', '4');
            case 'UPLOAD_MED':
              return it.hasDetails ? redispatch('ACTIVE_UPLOAD_MED', cleanText) : redispatch('ACTIVE_MEMBER', '1');
            case 'UPLOAD_RX':
              return redispatch('ACTIVE_MEMBER', '2');
            case 'UPLOAD_STUDY':
              return redispatch('ACTIVE_MEMBER', '3');
            case 'STICKERS':
              return redispatch('ACTIVE_MEMBER', '7');
            case 'SUPPORT':
              return redispatch('ACTIVE_MEMBER', '10');
            case 'NOTIFICATIONS':
              return redispatch('ACTIVE_MEMBER', 'NOTIFICACIONES');
            case 'LINK_PHONE':
              return redispatch('ACTIVE_MEMBER', 'VINCULAR');
            case 'UNSUBSCRIBE': {
              await updateState('ACTIVE_CHURN_REASON', { rdraft: null, pendingUpload: null, pendingDelete: null, _timeoutPromptShown: false });
              return { replyText: churnReasonText() };
            }
            case 'EDIT_PROFILE':
              if (subMode.startsWith('ACTIVE_EDIT_') || subMode === 'ACTIVE_FREE_UPDATE') break; // ya está en ese flujo
              return it.hasDetails ? redispatch('ACTIVE_MEMBER', cleanText) : redispatch('ACTIVE_MEMBER', '8');
            case 'HEALTH_QUESTION':
            case 'OTHER': {
              if (hardPending) break;
              await leaveSoftMode();
              const ai = await askNiro(cleanText, { name: user.fullName || undefined, scope: 'MIEMBRO_ACTIVO', lang });
              if (ai) return { replyText: ai + tr('\n\n_Escribí *MENU* para ver las opciones._', '\n\n_Ehai *MENU*._', '\n\n_Escreva *MENU* para ver as opções._', '\n\n_Type *MENU* to see the options._') };
              return { replyText: activeMenu() };
            }
            case 'ANSWER_CURRENT_STEP':
            default:
              break;
          }
        }
      }

      // Un número de menú (1–8) estando en "cargar medicamento/receta/estudio" es
      // elegir otra opción del menú, no el nombre de un fármaco ("3" → "no entendí
      // el medicamento" dos veces seguidas, visto en producción).
      if (['ACTIVE_UPLOAD_MED', 'ACTIVE_UPLOAD_RX', 'ACTIVE_UPLOAD_STUDY'].includes(subMode) && !msg.mediaBuffer && /^([1-9]|10)$/.test(cleanText)) {
        await updateState('ACTIVE_MEMBER', { rdraft: null });
        return BotStateMachine.handleMessage({ ...msg, routed: true });
      }

      // Salir de un sub-modo de carga → cierre lindo según el contexto.
      // OJO: en los pasos de avisos ("¿cuándo te aviso? … escribí LISTO para lo
      // normal") "listo" ES la respuesta del paso: antes se tomaba como "salir" y el
      // turno/recordatorio a medio cargar se tiraba diciendo "quedaron guardados".
      const listoAnswersStep = /^listo$/i.test(cleanText.replace(/[.!¡]+/g, '').trim()) && ['ACTIVE_REMIND_RANGE', 'ACTIVE_REMIND_LEAD', 'ACTIVE_REMIND_CONFIRM'].includes(subMode);
      if (subMode !== 'ACTIVE_MEMBER' && !listoAnswersStep && /^(listo|menu|men[uú]|0|sal[ií]r?|volver|cancelar|terminar)$/i.test(cleanText.replace(/[.!¡]+/g, '').trim())) {
        const wantsMenu = /^(menu|men[uú]|0)$/i.test(cleanText);
        // ¿Quedaba un recordatorio/turno a medio cargar (todavía sin guardar)?
        const pendingDraft = subMode.startsWith('ACTIVE_REMIND_') && !!getTempData().rdraft;
        await updateState('ACTIVE_MEMBER', { rdraft: null });
        if (pendingDraft) {
          const discarded = tr(
            `👍 Salí. *No guardé* el recordatorio que estabas cargando.`,
            `👍 Asẽma. *Nañongatúi* pe momandu'a.`,
            `👍 Saí. *Não salvei* o lembrete que você estava criando.`,
            `👍 Exited. I *didn't save* the reminder you were creating.`
          );
          return { replyText: wantsMenu ? `${discarded}\n\n${activeMenu()}` : `${discarded}\n\n_${tr('Escribí *MENU* para ver las opciones.', 'Ehai *MENU*.', 'Escreva *MENU* para ver as opções.', 'Type *MENU* to see the options.')}_` };
        }
        if (wantsMenu) return { replyText: activeMenu() };
        const isUpload = ['ACTIVE_UPLOAD_MED', 'ACTIVE_UPLOAD_RX', 'ACTIVE_UPLOAD_STUDY', 'ACTIVE_RX_CONFIRM', 'ACTIVE_ASK_CATEGORY'].includes(subMode);
        const isReminder = subMode === 'ACTIVE_REMINDER' || subMode === 'ACTIVE_APPOINTMENTS' || subMode.startsWith('ACTIVE_REMIND_');
        const isEdit = ['ACTIVE_EDIT_MENU', 'ACTIVE_EDIT_CONTACT', 'ACTIVE_EDIT_EMAIL', 'ACTIVE_EDIT_ADDRESS', 'ACTIVE_EDIT_ALLERGY', 'ACTIVE_EDIT_IDENTITY', 'ACTIVE_FREE_UPDATE'].includes(subMode);
        const body = isUpload
          ? tr(
              `✅ *¡Listo! Todo quedó guardado en tu bóveda cifrada.*\nSolo vos y tu médico pueden verlo ingresando tu PIN.`,
              `✅ *Oĩma! Opavave oñeguarda nde bóveda ñemíme.*`, `✅ *Pronto! Tudo ficou salvo no seu cofre criptografado.*\nSó você e seu médico podem ver, digitando seu PIN.`, `✅ *Done! Everything is saved in your encrypted vault.*\nOnly you and your doctor can see it by entering your PIN.`
            )
          : isReminder
            ? subMode === 'ACTIVE_APPOINTMENTS' || (getTempData().rdraft || {}).kind === 'APPOINTMENT'
              ? tr(`✅ *¡Listo! Tus citas quedaron guardadas.*`, `✅ *Oĩma! Nde turno oñeguarda.*`, `✅ *Pronto! Suas consultas ficaram salvas.*`, `✅ *Done! Your appointments are saved.*`)
              : tr(`✅ *¡Listo! Tus recordatorios de medicación quedaron guardados.*`, `✅ *Oĩma! Nde momandu'a oñeguarda.*`, `✅ *Pronto! Seus lembretes de medicação ficaram salvos.*`, `✅ *Done! Your medication reminders are saved.*`)
            : isEdit
              ? tr(`✅ *¡Listo! Tus datos quedaron actualizados.*`, `✅ *Oĩma! Nde datos oñembopyahu.*`, `✅ *Pronto! Seus dados foram atualizados.*`, `✅ *Done! Your details have been updated.*`)
              : tr(`✅ *¡Listo!*`, `✅ *Oĩma!*`, `✅ *Pronto!*`, `✅ *Done!*`);
        return { replyText: `${body}\n\n_${tr('Escribí *MENU* para ver las opciones.', 'Ehai *MENU* rehecha hag̃ua opciones.', 'Escreva *MENU* para ver as opções.', 'Type *MENU* to see the options.')}_` };
      }

      // Agradecimiento / muletilla ("gracias", "ok", "dale perfecto", 👍) → no se procesa
      // como dato en ningún sub-modo (antes "gracias" tras una respuesta daba error de
      // "no entendí el medicamento"). No cambia de estado.
      if (!msg.mediaBuffer && !subMode.startsWith('ACTIVE_REMIND_') && (isAck(cleanText) || /^[\u{1F44D}\u{1F64F}\u{1F44C}✅😊🙂]+$/u.test(cleanText.trim()))) {
        const isThanks = /graci|aguyj|aguij|obrigad|valeu|thank|thx/i.test(norm(cleanText));
        const head = isThanks ? tr('¡De nada! 🙂', 'Ndaipóri mba\'e! 🙂', 'De nada! 🙂', 'You\'re welcome! 🙂') : '👍';
        const tail =
          subMode === 'ACTIVE_MEMBER'
            ? tr('Escribí *MENU* o *INICIO* cuando quieras.', 'Ehai *MENU* rejaposévo ambue mba\'e.', 'Escreva *MENU* ou *INÍCIO* quando quiser.', 'Type *MENU* or *HOME* whenever you want.')
            : tr('Seguí cuando quieras, o escribí *LISTO* para volver al menú.', 'Ehai *LISTO* rejevy hag̃ua meñúpe.', 'Continue quando quiser, ou escreva *PRONTO* para voltar ao menu.', 'Continue whenever you like, or type *DONE* to go back to the menu.');
        return { replyText: `${head}\n_${tail}_` };
      }

      // Baja MASIVA de recordatorios / turnos ("borra los recordatorios y turnos",
      // "eliminá todos mis turnos", "borrá todo"). Funciona desde el menú, el submenú
      // y también CORTA el diálogo guiado (Juan quedó atascado en "¿cada cuántas horas?"
      // pidiendo esto y el bot tiraba "no entendí").
      if (!msg.mediaBuffer) {
        const inRemCtx = subMode === 'ACTIVE_REMINDER' || subMode === 'ACTIVE_APPOINTMENTS' || subMode.startsWith('ACTIVE_REMIND_');
        const delScope = bulkReminderDeleteScope(cleanText, inRemCtx);
        if (delScope) {
          const where: { userId: string; kind?: string } = { userId: user.id };
          if (delScope === 'MED') where.kind = 'MED';
          else if (delScope === 'APPT') where.kind = 'APPOINTMENT';
          // Turnos de doctor del catálogo: cancelar la reserva (libera el horario).
          await AppointmentService.cancelForReminders((await prisma.medicationReminder.findMany({ where, select: { id: true } })).map((r) => r.id));
          const { count } = await prisma.medicationReminder.deleteMany({ where });
          await updateState('ACTIVE_MEMBER', { rdraft: null });
          const label =
            delScope === 'MED'
              ? tr(count === 1 ? 'recordatorio de medicación' : 'recordatorios de medicación', "pohã momandu'a", count === 1 ? 'lembrete de medicação' : 'lembretes de medicação', count === 1 ? 'medication reminder' : 'medication reminders')
              : delScope === 'APPT'
                ? tr(count === 1 ? 'turno' : 'turnos', 'turno', count === 1 ? 'consulta' : 'consultas', count === 1 ? 'appointment' : 'appointments')
                : tr('recordatorios y turnos', "momandu'a ha turno", 'lembretes e consultas', 'reminders and appointments');
          return {
            replyText: count
              ? tr(
                  `🗑️ Listo, borré *${count}* ${label}.\n\n_Escribí *MENU* para ver las opciones._`,
                  `🗑️ Oĩma, aipe'a *${count}* ${label}.\n\n_Ehai *MENU*._`, `🗑️ Pronto, apaguei *${count}* ${label}.\n\n_Escreva *MENU* para ver as opções._`, `🗑️ Done, I deleted *${count}* ${label}.\n\n_Type *MENU* to see the options._`
                )
              : tr(
                  `No tenías ${label} para borrar.\n\n_Escribí *MENU* para ver las opciones._`,
                  `Ndaipóri ${label} aipe'a hag̃ua.\n\n_Ehai *MENU*._`, `Você não tinha ${label} para apagar.\n\n_Escreva *MENU* para ver as opções._`, `You had no ${label} to delete.\n\n_Type *MENU* to see the options._`
                ),
          };
        }
      }

      // Consultas en lenguaje natural sobre medicación / turnos ("¿a qué hora tomo X?",
      // "¿qué estoy tomando?", "¿cuál es mi próxima toma?", "ya tomé", "¿mi próximo turno?").
      // Funciona en cualquier momento MENOS mientras se está completando un diálogo guiado.
      // "perfil"/"ficha médica" es un pedido de VER el perfil (opción 4), no una consulta
      // de citas/medicación: answerQuery tomaba el "médico" de "perfil médico" como turno.
      if (!subMode.startsWith('ACTIVE_REMIND_') && !msg.mediaBuffer && !/\b(perfil|ficha)\b/.test(norm(cleanText))) {
        const answer = await MedicationReminderService.answerQuery(user.id, cleanText, lang);
        if (answer) return { replyText: answer };
      }

      // Vincular número real (para el login web) y activar notificaciones push:
      // funcionan SIEMPRE, estés en el sub-modo que estés — antes solo se
      // reconocían con subMode === 'ACTIVE_MEMBER', así que alguien "atascado"
      // dentro de otro sub-flujo (ej: actualización de perfil sin haber escrito
      // LISTO) los mandaba y el bot los interpretaba con la lógica de ESE
      // sub-modo en vez de reconocerlos — VINCULAR nunca llegaba a ejecutarse.
      if (/\b(vincular|entrar a la web|acceso web|no puedo entrar|login web|iniciar sesi[oó]n)\b/i.test(cleanText)) {
        // OJO: `rawPhone === user.phoneNumber` NO sirve para decidir esto — para una
        // cuenta @lid sin arreglar, `phoneNumber` se guardó como el propio `rawPhone`
        // (el id del lid) al crearse, así que esa comparación da "true" siempre y
        // el bot terminaba devolviendo el número raro del lid como si fuera el real.
        // La señal correcta es si ESTA conversación llega por @lid o no.
        if (!msg.isLid) {
          return {
            replyText: T(`✅ Tu número ya está vinculado. Ya podés entrar a *bio-pass.cnid.com.py/login* con *${user.phoneNumber}* y tu PIN.`, `✅ Seu número já está vinculado. Agora você pode entrar em *bio-pass.cnid.com.py/login* com *${user.phoneNumber}* e seu PIN.`, `✅ Your number is already linked. You can now log in at *bio-pass.cnid.com.py/login* with *${user.phoneNumber}* and your PIN.`),
          };
        }
        await updateState('ACTIVE_LINK_PHONE', {});
        return {
          replyText:
            T(`🔑 *Vincular tu número para el login web*\n\n` +
            `Tu WhatsApp no le pasa tu número real al bot (pasa con algunas cuentas, por privacidad), así que la web todavía no reconoce tu número. Escribí tu número completo con código de país, sin espacios (ej: *595981123456*), y lo verifico.\n\n_Escribí *SALIR* para cancelar._`, `🔑 *Vincular seu número para o login web*\n\n` +
            `Seu WhatsApp não passa seu número real para o bot (acontece com algumas contas, por privacidade), então a web ainda não reconhece seu número. Digite seu número completo com o código do país, sem espaços (ex: *595981123456*), e eu verifico.\n\n_Digite *SAIR* para cancelar._`, `🔑 *Link your number for web login*\n\n` +
            `Your WhatsApp doesn't share your real number with the bot (this happens with some accounts, for privacy), so the website doesn't recognize your number yet. Type your full number with country code, no spaces (e.g. *595981123456*), and I'll verify it.\n\n_Type *EXIT* to cancel._`),
        };
      }
      if (/\b(notificaci[oó]n(es)?|alertas?\s*push|activar\s*push|push)\b/i.test(cleanText)) {
        return {
          replyText:
            T(`🔔 *Activá notificaciones push en tu celular*\n\n` +
            `Además del aviso acá por WhatsApp, te avisamos al instante en la pantalla cada vez que alguien escanea tu QR de emergencia. Abrí este link y aceptá:\n${config.frontendUrl}/push/${user.emergencyToken}`, `🔔 *Ative as notificações push no seu celular*\n\n` +
            `Além do aviso aqui pelo WhatsApp, avisamos você na hora, na tela, sempre que alguém escanear seu QR de emergência. Abra este link e aceite:\n${config.frontendUrl}/push/${user.emergencyToken}`, `🔔 *Turn on push notifications on your phone*\n\n` +
            `Besides the alert here on WhatsApp, we'll notify you instantly on your screen every time someone scans your emergency QR. Open this link and accept:\n${config.frontendUrl}/push/${user.emergencyToken}`),
        };
      }

      // "Qué remedio tengo que tomar hoy" — funciona también por audio
      // (ya se transcribe antes de llegar acá) y en cualquier sub-modo.
      if (/\b(qu[eé]\s+(remedios?|medicamentos?|pastillas?)\s+(tengo|debo|hay)|remedios?\s+(de\s+hoy|pendientes?)|medicaci[oó]n\s+(de\s+hoy|pendiente)|qu[eé]\s+tomo\s+hoy|mis\s+remedios)\b/i.test(cleanText)) {
        const rms = await prisma.medicationReminder.findMany({
          where: { userId: user.id, active: true, kind: 'MED' },
          orderBy: { createdAt: 'asc' },
          select: { medication: true, dose: true, times: true, scheduleKind: true, intervalHours: true, nextDoseAt: true },
        });
        if (!rms.length) {
          return {
            replyText: tr(
              'No tenés medicación programada todavía. Escribí *5* para agregar un horario (ej: "Losartán 50 mg 08:00" o "cada 8 horas").',
              'Ndaipóri pohã momandu\'a gueteri. Ehai *5*.', 'Você ainda não tem medicação programada. Escreva *5* para adicionar um horário (ex: "Losartana 50 mg 08:00" ou "a cada 8 horas").', 'You don\'t have any scheduled medication yet. Type *5* to add a time (e.g. "Losartan 50 mg 08:00" or "every 8 hours").'
            ),
          };
        }
        const tz = config.timezone || 'America/Asuncion';
        const [nh, nm] = new Date()
          .toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false })
          .split(':')
          .map(Number);
        const nowMin = nh * 60 + nm;
        const pending: string[] = [];
        const done: string[] = [];
        for (const r of rms) {
          if (r.scheduleKind === 'INTERVAL' && r.nextDoseAt) {
            const nx = new Date(r.nextDoseAt).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
            pending.push(T(`💊 *${r.medication}*${r.dose ? ` (${r.dose})` : ''} — 🔁 ${MedicationReminderService.intervalLabel(r.intervalHours || 8)} · próxima ${nx}`, `💊 *${r.medication}*${r.dose ? ` (${r.dose})` : ''} — 🔁 ${MedicationReminderService.intervalLabel(r.intervalHours || 8)} · próxima ${nx}`, `💊 *${r.medication}*${r.dose ? ` (${r.dose})` : ''} — 🔁 ${MedicationReminderService.intervalLabel(r.intervalHours || 8)} · next ${nx}`));
            continue;
          }
          let times: string[] = [];
          try { times = JSON.parse(r.times); } catch { /* noop */ }
          for (const t of times) {
            const [h, m] = t.split(':').map(Number);
            const line = `💊 *${r.medication}*${r.dose ? ` (${r.dose})` : ''} — ⏰ ${t}`;
            (h * 60 + m >= nowMin ? pending : done).push(line);
          }
        }
        return {
          replyText:
            T(`📋 *Tu medicación de hoy:*\n\n` +
            (pending.length ? `*Pendiente:*\n${pending.join('\n')}\n\n` : '') +
            (done.length ? `*Ya pasó hoy:*\n${done.join('\n')}\n\n` : '') +
            tr('_Escribí *5* para ver/editar todos tus recordatorios._', '_Ehai *5*._', '_Escreva *5* para ver/editar todos os seus lembretes._', '_Type *5* to view/edit all your reminders._'), `📋 *Sua medicação de hoje:*\n\n` +
            (pending.length ? `*Pendente:*\n${pending.join('\n')}\n\n` : '') +
            (done.length ? `*Já passou hoje:*\n${done.join('\n')}\n\n` : '') +
            tr('_Escribí *5* para ver/editar todos tus recordatorios._', '_Ehai *5*._', '_Escreva *5* para ver/editar todos os seus lembretes._', '_Type *5* to view/edit all your reminders._'), `📋 *Your medication today:*\n\n` +
            (pending.length ? `*Pending:*\n${pending.join('\n')}\n\n` : '') +
            (done.length ? `*Earlier today:*\n${done.join('\n')}\n\n` : '') +
            tr('_Escribí *5* para ver/editar todos tus recordatorios._', '_Ehai *5*._', '_Escreva *5* para ver/editar todos os seus lembretes._', '_Type *5* to view/edit all your reminders._')),
        };
      }

      // "MENU" / "opciones" / "hola" en el menú → mostrar el menú real (no la IA)
      if (subMode === 'ACTIVE_MEMBER' && /^(menu|men[uú]|opciones|inicio|hola|buenas|0)$/i.test(cleanText)) {
        return { replyText: activeMenu() };
      }

      // Sub-modo: cargar medicamento (foto de la caja/blíster o texto)
      if (subMode === 'ACTIVE_UPLOAD_MED') {
        if (msg.mediaBuffer) {
          const r = await ingestMedFromInput({
            buffer: msg.mediaBuffer,
            filename: msg.mediaFilename || 'medicamento.jpg',
            source: 'photo',
          });
          if (!r) {
            // No se pudo leer nombre/dosis automáticamente — igual se guarda la
            // foto (no hace falta transcribirla para que quede en el perfil).
            // Se puede pedir de vuelta después (ej: "mostrame mi medicamento").
            const saved = await StorageService.saveFile(
              'medical_studies',
              `med_${user!.id}_${Date.now()}.${extFrom(msg.mediaFilename, msg.mediaMimeType)}`,
              msg.mediaBuffer
            );
            await prisma.medicalStudy.create({
              data: { userId: user!.id, title: 'Foto de medicamento', studyType: 'OTHER', studyDate: new Date(), fileUrl: saved.fileUrl },
            });
            return {
              replyText: tr(
                '✅ *Foto guardada en tu bóveda.*\n_Si querés que aparezca en tu lista de medicación, escribí el nombre (ej: "Losartán 50 mg, 1 vez al día"). O mandá otra o *LISTO*._',
                '✅ *Ta\'anga oñeguarda.*\n\n_Ehai iréra térã emondo ambue térã *LISTO*._', '✅ *Foto salva no seu cofre.*\n_Se quiser que apareça na sua lista de medicação, escreva o nome (ex: "Losartana 50 mg, 1 vez ao dia"). Ou mande outra ou *PRONTO*._', '✅ *Photo saved in your vault.*\n_If you want it to appear in your medication list, type the name (e.g. "Losartan 50 mg, once a day"). Or send another one or *DONE*._'
              ),
            };
          }
          return { replyText: medUpdateMsg(r) + tr('\n\n_Mandá otro o escribí *LISTO*._', '\n\n_Emondo ambue térã ehai *LISTO*._', '\n\n_Mande outro ou escreva *PRONTO*._', '\n\n_Send another one or type *DONE*._') };
        }
        if (cleanText) {
          // No ingerir preguntas / pedidos / frases / muletillas como si fueran fármacos
          // ("mostrame mi medicamento", "me gustaría ver si tengo cita", "gracias", etc.).
          const looksLikeQuestion =
            isAck(cleanText) ||
            isSmallTalk(cleanText) ||
            /[?¿]/.test(cleanText) ||
            /\b(quiero|me\s+gustar[ií]a|podr[ií]a|pod[eé]s|mostr[aá]|mostrame|decime|ver\s+si|a\s+ver|necesito\s+saber|tengo\s+(alg|un|algun)|hay\s+(alg|un)|cu[aá]ndo|d[oó]nde|c[oó]mo\s|qu[eé]\s+(remedio|medic|cita|turno|tengo|debo|tomo))\b/i.test(cleanText) ||
            cleanText.split(/\s+/).length > 8;
          if (looksLikeQuestion) {
            const ans = await MedicationReminderService.answerQuery(user.id, cleanText, lang);
            if (ans) return { replyText: ans };
            const asReminder = await tryStartReminderFromText(cleanText);
            if (asReminder) return asReminder;
            return {
              replyText: tr(
                '💊 Estás en *Cargar medicamento*. Mandá el *nombre* (ej: _"Losartán 50 mg, 1 vez al día"_), una *foto*, o escribí *LISTO* para salir.',
                '💊 Ehai pe pohã réra térã *LISTO*.', '💊 Você está em *Cadastrar medicamento*. Mande o *nome* (ex: _"Losartana 50 mg, 1 vez ao dia"_), uma *foto*, ou escreva *PRONTO* para sair.', '💊 You\'re in *Add medication*. Send the *name* (e.g. _"Losartan 50 mg, once a day"_), a *photo*, or type *DONE* to exit.'
              ),
            };
          }
          const r = await ingestMedFromInput({ text: cleanText, source: 'manual' });
          if (!r) {
            return {
              replyText: tr(
                '😕 No entendí el medicamento. Escribilo así: *Nombre Dosis Frecuencia*\n_Ej: Metformina 850 mg, 2 veces al día_',
                '😕 Ndaikũmbýi. Ehai péicha: *Réra Dosis Mboýpa*', '😕 Não entendi o medicamento. Escreva assim: *Nome Dose Frequência*\n_Ex: Metformina 850 mg, 2 vezes ao dia_', '😕 I didn\'t understand the medication. Write it like this: *Name Dose Frequency*\n_E.g. Metformin 850 mg, twice a day_'
              ),
            };
          }
          return { replyText: medUpdateMsg(r) + tr('\n\n_Agregá otro o escribí *LISTO*._', '\n\n_Embojoapy ambue térã ehai *LISTO*._', '\n\n_Adicione outro ou escreva *PRONTO*._', '\n\n_Add another one or type *DONE*._') };
        }
        return {
          replyText: tr(
            '💊 Mandá una *foto del medicamento* (caja/blíster) o escribí *nombre + dosis + frecuencia*.\n_Escribí *LISTO* cuando termines._',
            '💊 Emondo pe *pohã ra\'anga* térã ehai *réra + dosis + mboýpa*.\n_Ehai *LISTO* rehóvo._', '💊 Mande uma *foto do medicamento* (caixa/blister) ou escreva *nome + dose + frequência*.\n_Escreva *PRONTO* quando terminar._', '💊 Send a *photo of the medication* (box/blister pack) or type *name + dose + frequency*.\n_Type *DONE* when you\'re finished._'
          ),
        };
      }

      // Sub-modo: cargar receta
      if (subMode === 'ACTIVE_UPLOAD_RX') {
        if (!msg.mediaBuffer) {
          const asReminder = cleanText ? await tryStartReminderFromText(cleanText) : null;
          if (asReminder) return asReminder;
          return {
            replyText: tr(
              '📄 Mandá la *foto o PDF de la receta*. Podés mandar varias.\n_Escribí *LISTO* cuando termines._',
              '📄 Emondo pe *receta ra\'anga térã PDF*.\n_Ehai *LISTO* rehóvo._', '📄 Mande a *foto ou PDF da receita*. Você pode mandar várias.\n_Escreva *PRONTO* quando terminar._', '📄 Send the *photo or PDF of the prescription*. You can send several.\n_Type *DONE* when you\'re finished._'
            ),
          };
        }
        const rx = await saveReceta(msg.mediaBuffer, msg.mediaFilename || 'receta.jpg');
        return recetaReply(rx);
      }

      // Sub-modo: confirmar si sumar los medicamentos de la receta a "medicación actual"
      if (subMode === 'ACTIVE_RX_CONFIRM') {
        const pending = (getTempData().pendingRxMeds || []) as Array<{ name: string; dose?: string; frequency?: string }>;
        if (cleanText === '1' || /^s[ií]$/i.test(cleanText) || /\b(si|sim|yes|yeah|yep)\b/.test(lc) || (isAffirmative(cleanText) && !isNegative(cleanText))) {
          const { list, added, updated } = mergeMedications(meds, pending, 'receta');
          await persistMeds(list);
          const conflicts = medicationConflicts(list, user.severeAllergies, user.contraindicatedMeds);
          await updateState('ACTIVE_UPLOAD_RX', { pendingRxMeds: [] });
          return {
            replyText:
              medUpdateMsg({ added, updated, list, conflicts }) +
              tr('\n\n_Mandá otra receta o escribí *LISTO*._', '\n\n_Emondo ambue térã ehai *LISTO*._', '\n\n_Mande outra receita ou escreva *PRONTO*._', '\n\n_Send another prescription or type *DONE*._'),
          };
        }
        await updateState('ACTIVE_UPLOAD_RX', { pendingRxMeds: [] });
        return {
          replyText: tr(
            '👍 Ok, la receta quedó guardada y no toqué tu medicación.\n\n_Mandá otra receta o escribí *LISTO*._',
            '👍 Oĩma, receta oñeguarda.\n\n_Emondo ambue térã ehai *LISTO*._', '👍 Ok, a receita ficou salva e não mexi na sua medicação.\n\n_Mande outra receita ou escreva *PRONTO*._', '👍 Ok, the prescription is saved and I didn\'t change your medication.\n\n_Send another prescription or type *DONE*._'
          ),
        };
      }

      // ---------- Baja voluntaria ("El Puente de la Empatía") ----------
      // Paso 1 → eligió motivo [1]-[4]: respuesta empática + oferta de 15 días
      // (o, si ya la usó antes, directo al último paso sin repetirla).
      if (subMode === 'ACTIVE_CHURN_REASON') {
        const reasonMatch = cleanText.trim().match(/^[1-4]$/);
        if (!reasonMatch) {
          return { replyText: tr('Elegí una opción del *1* al *4*.\n\n', 'Eiporavo *1* - *4*.\n\n', 'Escolha uma opção de *1* a *4*.\n\n', 'Choose an option from *1* to *4*.\n\n') + churnReasonText() };
        }
        const reason = reasonMatch[0] as '1' | '2' | '3' | '4';
        if (user.retentionOfferUsedAt) {
          await updateState('ACTIVE_CHURN_FINAL', { churnReason: reason });
          return { replyText: `${churnAlreadyUsedText()}\n\n${churnFinalText()}` };
        }
        await updateState('ACTIVE_CHURN_OFFER', { churnReason: reason });
        return { replyText: churnOfferText(reason) };
      }

      // Paso 2 → responde a la oferta de 15 días.
      if (subMode === 'ACTIVE_CHURN_OFFER') {
        if (cleanText.trim() === '1' || isAffirmative(cleanText)) {
          const expiry = await PaymentService.grantCourtesyDays(user.id, 15);
          await updateState('ACTIVE_MEMBER', { churnReason: null });
          return { replyText: churnAcceptedText(expiry) };
        }
        await updateState('ACTIVE_CHURN_FINAL', {});
        return { replyText: churnFinalText() };
      }

      // Paso 4 → última instancia: pausar vs. borrar todo.
      if (subMode === 'ACTIVE_CHURN_FINAL') {
        if (cleanText.trim() === '1' || isAffirmative(cleanText)) {
          const latestSub = await prisma.subscription.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
          if (latestSub) await prisma.subscription.update({ where: { id: latestSub.id }, data: { status: 'PAUSED' } });
          await prisma.user.update({ where: { id: user.id }, data: { status: 'PAUSED', onboardingState: 'PAUSED' } });
          return { replyText: churnPausedText() };
        }
        if (cleanText.trim() === '2' || isNegative(cleanText)) {
          await updateState('ACTIVE_CHURN_CONFIRM_DELETE', {});
          return { replyText: churnConfirmDeleteText() };
        }
        return { replyText: tr('Elegí *[1]* o *[2]*.\n\n', 'Eiporavo *[1]* térã *[2]*.\n\n', 'Escolha *[1]* ou *[2]*.\n\n', 'Choose *[1]* or *[2]*.\n\n') + churnFinalText() };
      }

      // Confirmación dura antes del borrado físico e irreversible.
      if (subMode === 'ACTIVE_CHURN_CONFIRM_DELETE') {
        if (/^confirmar$|^confirm$/i.test(cleanText.trim())) {
          await AccountPurgeService.purgeUser(user.id);
          return { replyText: churnDeletedText() };
        }
        await updateState('ACTIVE_MEMBER', {});
        return {
          replyText:
            tr('👍 No borré nada — seguís siendo parte de Bio-Pass.', '👍 Nda\'aguetei mba\'eve.', '👍 Não apaguei nada — você continua fazendo parte do Bio-Pass.', '👍 I didn\'t delete anything — you\'re still part of Bio-Pass.') +
            `\n\n_${tr('Escribí *MENU* para ver las opciones.', 'Ehai *MENU*.', 'Escreva *MENU* para ver as opções.', 'Type *MENU* to see the options.')}_`,
        };
      }

      // Sub-modo: cargar estudio / evaluación médica
      if (subMode === 'ACTIVE_UPLOAD_STUDY') {
        if (!msg.mediaBuffer) {
          const asReminder = cleanText ? await tryStartReminderFromText(cleanText) : null;
          if (asReminder) return asReminder;
          return {
            replyText: tr(
              '🧪 Mandá la *foto o PDF del estudio* (laboratorio, radiografía, tomografía, ECG, informe). Podés mandar varios.\n_Escribí *LISTO* cuando termines._',
              '🧪 Emondo pe *estudio ra\'anga térã PDF*.\n_Ehai *LISTO* rehóvo._', '🧪 Mande a *foto ou PDF do exame* (laboratório, radiografia, tomografia, ECG, laudo). Você pode mandar vários.\n_Escreva *PRONTO* quando terminar._', '🧪 Send the *photo or PDF of the test result* (lab work, X-ray, CT scan, ECG, report). You can send several.\n_Type *DONE* when you\'re finished._'
            ),
          };
        }
        return saveEstudio(msg.mediaBuffer, msg.mediaFilename || 'estudio.jpg');
      }

      // Sub-modo: submenú de descargas ([9]) — elegir QUÉ.
      if (subMode === 'ACTIVE_DOWNLOAD_MENU') {
        if (isResetCmd(cleanText) || /^(men[uú]|inicio|salir|listo|volver)$/i.test(norm(cleanText))) {
          await updateState('ACTIVE_MEMBER', { dl: null });
          return { replyText: activeMenu() };
        }
        const opt = DL_BY_NUMBER[cleanText.trim()];
        if (!opt) {
          return { replyText: tr('Elegí una opción del *1* al *7*, o escribí *MENU* para volver.\n\n', 'Eiporavo *1*–*7*.\n\n', 'Escolha uma opção de *1* a *7*, ou escreva *MENU* para voltar.\n\n', 'Choose an option from *1* to *7*, or type *MENU* to go back.\n\n') + downloadMenuText() };
        }
        // El kit de stickers no tiene historial: se genera al momento, sin fechas.
        if (opt === 'STICKERS') {
          await updateState('ACTIVE_MEMBER', { dl: null });
          return runDownload(opt, ALL_DATES);
        }
        await updateState('ACTIVE_DOWNLOAD_RANGE', { dl: { opt } });
        return { replyText: askRangeText(opt) };
      }

      // Sub-modo: submenú de descargas — elegir DESDE / HASTA.
      if (subMode === 'ACTIVE_DOWNLOAD_RANGE') {
        const opt = ((getTempData().dl || {}).opt || 'ALL') as DlOpt;
        if (isResetCmd(cleanText) || /^(men[uú]|inicio|salir|volver)$/i.test(norm(cleanText))) {
          await updateState('ACTIVE_MEMBER', { dl: null });
          return { replyText: activeMenu() };
        }
        if (/^(atras|atrás|cambiar|otra)$/i.test(norm(cleanText))) {
          await updateState('ACTIVE_DOWNLOAD_MENU', { dl: null });
          return { replyText: downloadMenuText() };
        }
        const range = parseDateRange(cleanText);
        if (!range) {
          return {
            replyText:
              tr(
                `😕 No entendí ese período.\n\n`,
                `😕 Ndaikatúi aikuaa upe ára.\n\n`, `😕 Não entendi esse período.\n\n`, `😕 I didn't understand that time period.\n\n`
              ) + askRangeText(opt),
          };
        }
        await updateState('ACTIVE_MEMBER', { dl: null });
        return runDownload(opt, range);
      }

      // Sub-modo: llegó un archivo sin haber elegido categoría
      if (subMode === 'ACTIVE_ASK_CATEGORY') {
        const pend = getTempData().pendingUpload as { name: string; names?: string[] } | undefined;
        const names: string[] = pend?.names?.length ? pend.names : pend?.name ? [pend.name] : [];
        // Otro archivo mientras todavía no dijo qué son: se SUMA a la tanda. Antes
        // solo se guardaba el primero y el resto se perdía (de 20 fotos mandadas
        // seguidas desde el menú quedaba 1).
        if (msg.mediaBuffer) {
          const name = `pending_${user.id}_${Date.now()}${Math.random().toString(36).slice(2, 6)}.${extFrom(msg.mediaFilename, msg.mediaMimeType)}`;
          await StorageService.saveFile('medical_studies', name, msg.mediaBuffer);
          names.push(name);
          await updateState('ACTIVE_ASK_CATEGORY', { pendingUpload: { name: names[0], names } });
          return { replyText: askCategoryText(names.length) };
        }
        if (!names.length) {
          await updateState('ACTIVE_MEMBER', {});
          return { replyText: activeMenu() };
        }
        // "olvida", "fue un error", "me equivoqué", "no era eso"… — el archivo se
        // mandó SIN querer y no hay que categorizarlo. Antes solo "cancelar/LISTO"
        // salían de acá; cualquier otra cosa (incluida esta frase muy común)
        // quedaba repitiendo "¿Qué es lo que mandaste?" en bucle.
        const mistakeWords = norm(cleanText).replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
        const isMistake =
          mistakeWords.length &&
          mistakeWords.split(' ').length <= 8 &&
          /\b(olvid\w*|equivoqu\w*|error|sin querer|no importa|ignora\w*|dejalo|nada|mal|no era eso)\b/.test(mistakeWords);
        if (isMistake) {
          await updateState('ACTIVE_MEMBER', { pendingUpload: null });
          return {
            replyText: tr(
              '👍 Listo, no lo guardé.\n\n_Escribí *MENU* para ver las opciones._',
              '👍 Oĩma, nda\'aguardái.\n\n_Ehai *MENU*._', '👍 Pronto, não salvei.\n\n_Escreva *MENU* para ver as opções._', '👍 Okay, I didn\'t save it.\n\n_Type *MENU* to see the options._'
            ),
          };
        }
        const catWords = norm(cleanText);
        const choice = /^[1234]$/.test(cleanText)
          ? cleanText
          : /\b(comprobante|pago|transferencia)\b/.test(catWords)
            ? '4'
            : /\b(estudios?|analisis|laboratorio|radiograf\w*|ecograf\w*|resultados?)\b/.test(catWords)
              ? '3'
              : /\brecetas?\b/.test(catWords)
                ? '2'
                : /\b(medicament\w*|remedios?|pastillas?)\b/.test(catWords)
                  ? '1'
                  : '';
        if (!choice) return { replyText: askCategoryText(names.length) };

        const files: { name: string; buf: Buffer }[] = [];
        for (const n of names) {
          const b = await StorageService.getFile('medical_studies', n);
          if (b && b.length) files.push({ name: n, buf: b });
        }
        if (!files.length) {
          await updateState('ACTIVE_MEMBER', { pendingUpload: null });
          return { replyText: tr('No encontré el archivo, reenvialo por favor.', 'Ndajuhúi pe archivo, emondo jey.', 'Não encontrei o arquivo, reenvie por favor.', 'I couldn\'t find the file, please resend it.') };
        }
        const many = files.length > 1;
        if (choice === '4') {
          await updateState('ACTIVE_MEMBER', { pendingUpload: null });
          const last = files[files.length - 1];
          return receiveProof(last.buf, last.name, undefined);
        }
        if (choice === '1') {
          let lastOk: Awaited<ReturnType<typeof ingestMedFromInput>> = null;
          for (const f of files) {
            const r = await ingestMedFromInput({ buffer: f.buf, filename: f.name, source: 'photo' });
            if (r) lastOk = r;
          }
          await updateState('ACTIVE_UPLOAD_MED', { pendingUpload: null });
          return {
            replyText:
              (lastOk
                ? medUpdateMsg(lastOk)
                : tr('😕 No pude leer el medicamento en la foto. Escribí *nombre + dosis + frecuencia*.', '😕 Ndaikatúi. Ehai iréra + dosis + mboýpa.', '😕 Não consegui ler o medicamento na foto. Escreva *nome + dose + frequência*.', '😕 I couldn\'t read the medication in the photo. Type *name + dose + frequency*.')) +
              tr('\n\n_Mandá otro o escribí *LISTO*._', '\n\n_Emondo ambue térã ehai *LISTO*._', '\n\n_Mande outro ou escreva *PRONTO*._', '\n\n_Send another one or type *DONE*._'),
          };
        }
        if (choice === '2') {
          await updateState('ACTIVE_UPLOAD_RX', { pendingUpload: null });
          let rx = await saveReceta(files[0].buf, files[0].name);
          for (const f of files.slice(1)) {
            const more = await saveReceta(f.buf, f.name);
            rx = { ...more, medications: [...rx.medications, ...more.medications] };
          }
          const r = await recetaReply(rx);
          return many ? { ...r, replyText: tr(`📄 *${files.length} recetas guardadas.*\n\n`, `📄 *${files.length} receta.*\n\n`, `📄 *${files.length} receitas salvas.*\n\n`, `📄 *${files.length} prescriptions saved.*\n\n`) + r.replyText } : r;
        }
        await updateState('ACTIVE_UPLOAD_STUDY', { pendingUpload: null });
        let lastReply: BotResponse = { replyText: '' };
        for (const f of files) lastReply = await saveEstudio(f.buf, f.name);
        return many
          ? {
              replyText: tr(
                `✅ *${files.length} archivos guardados en tu bóveda cifrada.*\n_Solo vos y tu médico pueden verlos con tu PIN._\n\n_Mandá otro archivo o escribí *LISTO*._`,
                `✅ *${files.length} archivo oñeguarda nde bóvedape.*\n\n_Emondo ambue térã ehai *LISTO*._`, `✅ *${files.length} arquivos salvos no seu cofre criptografado.*\n_Só você e seu médico podem vê-los com seu PIN._\n\n_Mande outro arquivo ou escreva *PRONTO*._`, `✅ *${files.length} files saved in your encrypted vault.*\n_Only you and your doctor can see them with your PIN._\n\n_Send another file or type *DONE*._`
              ),
            }
          : lastReply;
      }

      // Sub-modos: [5] recordatorios de medicación (ACTIVE_REMINDER) · [6] citas y turnos (ACTIVE_APPOINTMENTS)
      if (subMode === 'ACTIVE_REMINDER' || subMode === 'ACTIVE_APPOINTMENTS') {
        const apptMode = subMode === 'ACTIVE_APPOINTMENTS';
        // Si el usuario tira otra opción del menú principal o "menu"/"perfil", salimos
        // del submenú y lo procesamos como si viniera del menú — no queda atascado.
        if ((apptMode ? /^([1-57-9]|10)$/ : /^([1-46-9]|10)$/).test(cleanText) || /^(men[uú]|inicio|perfil|hola|buenas?)$/i.test(cleanText)) {
          await updateState('ACTIVE_MEMBER', { rdraft: null });
          return BotStateMachine.handleMessage(msg);
        }
        // Turnos que ya pasaron de fecha no se muestran más — no aportan nada verlos
        // en la lista (no se puede "reactivar" algo que ya ocurrió). Medicación no
        // se filtra por fecha: un recordatorio pausado sigue siendo relevante.
        const list = () => (apptMode ? listAppointments() : listMedReminders());

        let rows = await list();
        let pendPay = apptMode ? await pendingPayAppts() : [];
        const showList = (current = rows) => (apptMode ? apptsMenuText(current, pendPay) : medsMenuText(current));

        if (apptMode && isCancelBookingCmd(cleanText)) {
          const out = await cancelPendingBookings();
          pendPay = await pendingPayAppts();
          return { replyText: out + '\n\n' + showList(await list()) };
        }

        // Foto de la receta / indicación médica → OCR y arma los recordatorios
        // solo (nombre + horario, incluida frecuencia tipo "cada 8 horas").
        if (msg.mediaBuffer && apptMode) {
          // En citas no se usan fotos: se procesa como un archivo suelto desde el menú.
          await updateState('ACTIVE_MEMBER', { rdraft: null });
          return BotStateMachine.handleMessage({ ...msg, routed: true });
        }
        if (msg.mediaBuffer) {
          const rx = await OcrAiService.processPrescription(msg.mediaBuffer, msg.mediaFilename || 'receta.jpg');
          const created: string[] = [];
          const skipped: string[] = [];
          for (const m of rx.medications || []) {
            const guess = MedicationReminderService.parse(`${m.name} ${m.dose || ''} ${m.frequency || ''}`.trim());
            if (guess) {
              const row = await prisma.medicationReminder.create({
                data: { userId: user.id, medication: guess.medication, dose: guess.dose || m.dose || null, times: JSON.stringify(guess.times) },
              });
              created.push(`💊 *${row.medication}*${row.dose ? ` (${row.dose})` : ''} — ⏰ ${guess.times.join(', ')}`);
            } else {
              skipped.push(`• ${m.name}${m.frequency ? ` (${m.frequency})` : ''}`);
            }
          }
          rows = await list();
          if (!created.length && !skipped.length) {
            return {
              replyText: tr(
                '😕 No pude leer medicamentos con horario en esa imagen. Probá con más luz, o escribí el horario a mano (ej: "Losartán 50 mg 08:00 y 20:00").',
                '😕 Ndaikatúi amoñe\'ẽ pohã ha hora upe ta\'angápe. Ehai réra + hora.', '😕 Não consegui ler medicamentos com horário nessa imagem. Tente com mais luz, ou escreva o horário à mão (ex: "Losartana 50 mg 08:00 e 20:00").', '😕 I couldn\'t read any medications with times in that image. Try with more light, or type the schedule yourself (e.g. "Losartan 50 mg 08:00 and 20:00").'
              ),
            };
          }
          return {
            replyText:
              (created.length ? tr(`✅ *Recordatorios creados desde la foto:*\n`, `✅ *Momandu'a oñeguarda:*\n`, `✅ *Lembretes criados a partir da foto:*\n`, `✅ *Reminders created from the photo:*\n`) + created.join('\n') + '\n\n' : '') +
              (skipped.length
                ? tr(
                    `⚠️ *No pude armar horario para:*\n${skipped.join('\n')}\n_Escribilos a mano, ej: "Losartán 50 mg 08:00" o "cada 8 horas"._\n\n`,
                    `⚠️ *Ndaikatúi:*\n${skipped.join('\n')}\n\n`, `⚠️ *Não consegui montar horário para:*\n${skipped.join('\n')}\n_Escreva-os à mão, ex: "Losartana 50 mg 08:00" ou "a cada 8 horas"._\n\n`, `⚠️ *I couldn't set up a schedule for:*\n${skipped.join('\n')}\n_Type them in yourself, e.g. "Losartan 50 mg 08:00" or "every 8 hours"._\n\n`
                  )
                : '') +
              showList(rows),
          };
        }

        // "VER" / "lista" / "mostrame todos" — antes esto caía en el parser de
        // "agregar" de más abajo y "ver" se colaba como si fuera el NOMBRE de un
        // medicamento nuevo (matcheaba el patrón de texto libre sin querer).
        if (/^(ver|ver todo|ver todos|ver lista|lista|listar|mostrar|mostrame|mostrame todo|mostrame todos|mis recordatorios)$/i.test(norm(cleanText))) {
          return { replyText: showList() };
        }

        // parar TODOS / activar TODOS — frenar de una todos los avisos de esta
        // lista sin borrarlos (se pueden volver a activar). El borrado masivo ya
        // lo resuelve `bulkReminderDeleteScope`, con su confirmación.
        const bulkPause = norm(cleanText).match(/^(parar|pausar|detener|frenar|suspender|desactivar|activar|reactivar|reanudar|prender)\s+(todos?|todas?)$/);
        if (bulkPause) {
          const activate = /^(activar|reactivar|reanudar|prender)$/.test(bulkPause[1]);
          if (!rows.length) return { replyText: showList() };
          const { count } = await prisma.medicationReminder.updateMany({
            where: { id: { in: rows.map((r) => r.id) } },
            data: { active: activate },
          });
          return {
            replyText:
              tr(
                activate
                  ? `▶️ Activé los ${count} avisos de esta lista.`
                  : `🛑 Paré los ${count} avisos de esta lista. No te aviso más hasta que escribas *activar todos* (siguen guardados).`,
                activate ? `▶️ ${count} oñemyendy.` : `🛑 ${count} oñembopyta.`, activate
                  ? `▶️ Ativei os ${count} avisos desta lista.`
                  : `🛑 Parei os ${count} avisos desta lista. Não te aviso mais até você escrever *ativar todos* (continuam salvos).`, activate
                  ? `▶️ I turned on the ${count} alerts in this list.`
                  : `🛑 I stopped the ${count} alerts in this list. I won't alert you again until you type *activate all* (they stay saved).`
              ) +
              '\n\n' +
              showList(await list()),
          };
        }

        // borrar N / pausar N / activar N
        const cmd = cleanText.match(/^(borrar|eliminar|quitar|sacar|cancelar|pausar|parar|detener|frenar|suspender|desactivar|activar|reactivar|reanudar|retomar)\s+(\d{1,2})/i);
        if (cmd) {
          const idx = parseInt(cmd[2], 10) - 1;
          const target = rows[idx];
          if (!target) return { replyText: tr(`No hay ${apptMode ? 'una cita' : 'un recordatorio'} *${idx + 1}* en esta lista.`, `Ndaipóri *${idx + 1}*.`, `Não há ${apptMode ? 'uma consulta' : 'um lembrete'} *${idx + 1}* nesta lista.`, `There's no ${apptMode ? 'appointment' : 'reminder'} *${idx + 1}* in this list.`) + '\n\n' + showList() };
          const verb = cmd[1].toLowerCase();
          if (/^(borrar|eliminar|quitar|sacar|cancelar)/.test(verb)) {
            await AppointmentService.cancelForReminders([target.id]);
            await prisma.medicationReminder.delete({ where: { id: target.id } });
            return { replyText: tr(`🗑️ ${apptMode ? 'Cancelé la cita' : 'Borré el recordatorio de'} *${target.medication}*.`, `🗑️ Aipe'a *${target.medication}*.`, `🗑️ ${apptMode ? 'Cancelei a consulta' : 'Apaguei o lembrete de'} *${target.medication}*.`, `🗑️ ${apptMode ? 'Cancelled the appointment' : 'Deleted the reminder for'} *${target.medication}*.`) + '\n\n' + showList(await list()) };
          }
          const activate = /^(activar|reactivar|reanudar|retomar)/.test(verb);
          await prisma.medicationReminder.update({ where: { id: target.id }, data: { active: activate } });
          return { replyText: tr(`${activate ? '▶️ Activé' : '⏸️ Pausé'} el aviso de *${target.medication}*.`, `*${target.medication}* ${activate ? 'oñemyendy' : 'oñembopyta'}.`, `${activate ? '▶️ Ativei' : '⏸️ Pausei'} o aviso de *${target.medication}*.`, `${activate ? '▶️ Turned on' : '⏸️ Paused'} the alert for *${target.medication}*.`) + '\n\n' + showList(await list()) };
        }

        // editar N — carga ese recordatorio como borrador (con `id`, marca de modo
        // edición) y pregunta qué campo cambiar. Reusa TODO el diálogo guiado
        // existente (NAME/SCHED/WHEN/DOSE/LEAD, con su respaldo de IA incluido) —
        // advanceRemind() detecta `draft.id` y actualiza en vez de crear.
        // "cambiá el horario del 1 a las 9" / "modificar el 2" → editar N (antes,
        // sin IA, creaba un recordatorio nuevo llamado "Cambiá horario del").
        const editCmd =
          cleanText.match(/^editar\s+(\d{1,2})/i) ||
          norm(cleanText).match(/^(?:cambia\w*|cambi[aá]|modific\w*|mov[eé]\w*|edit\w*|corregi\w*)\s+(?:el\s+|la\s+|los\s+)?(?:horarios?|hora|recordatorio|turno|cita|alarma)?\s*(?:del|de\s+la|de|el|la|n[°º.]?|nro\.?|numero|#)?\s*(\d{1,2})\b/);
        if (editCmd) {
          const idx = parseInt(editCmd[1], 10) - 1;
          const target = rows[idx];
          if (!target) return { replyText: tr(`No hay ${apptMode ? 'una cita' : 'un recordatorio'} *${idx + 1}* en esta lista.`, `Ndaipóri *${idx + 1}*.`, `Não há ${apptMode ? 'uma consulta' : 'um lembrete'} *${idx + 1}* nesta lista.`, `There's no ${apptMode ? 'appointment' : 'reminder'} *${idx + 1}* in this list.`) + '\n\n' + showList() };
          const editDraft: Partial<ReminderDraft> = {
            id: target.id,
            kind: (target.kind as 'MED' | 'APPOINTMENT') || 'MED',
            medication: target.medication,
            dose: target.dose,
            scheduleKind: (target.scheduleKind as 'CLOCK' | 'INTERVAL' | undefined) || undefined,
            times: target.times ? JSON.parse(target.times) : [],
            intervalHours: target.intervalHours ?? undefined,
            anchorAt: target.anchorAt ? new Date(target.anchorAt).toISOString() : undefined,
            whenAt: target.whenAt ? new Date(target.whenAt).toISOString() : undefined,
            leadMinutes: target.leadMinutes,
            startsAt: target.startsAt ? new Date(target.startsAt).toISOString() : undefined,
            endsAt: target.endsAt ? new Date(target.endsAt).toISOString() : undefined,
            // Ya tiene vigencia decidida: editar el horario no debe volver a
            // preguntar desde/hasta (se cambia eligiendo la opción de fechas).
            rangeAsked: true,
          };
          await updateState('ACTIVE_REMIND_EDIT_PICK', { rdraft: editDraft });
          const opts =
            T(target.kind === 'APPOINTMENT'
              ? '*[1]* Nombre/motivo\n*[2]* Fecha y hora\n*[3]* Anticipación del aviso\n*[4]* Desde / hasta cuándo avisar'
              : target.scheduleKind === 'INTERVAL'
                ? '*[1]* Nombre\n*[2]* Cada cuánto\n*[3]* Última toma\n*[4]* Dosis\n*[5]* Desde / hasta cuándo avisar'
                : '*[1]* Nombre\n*[2]* Horarios\n*[3]* Dosis\n*[4]* Desde / hasta cuándo avisar', target.kind === 'APPOINTMENT'
              ? '*[1]* Nome/motivo\n*[2]* Data e hora\n*[3]* Antecedência do aviso\n*[4]* De / até quando avisar'
              : target.scheduleKind === 'INTERVAL'
                ? '*[1]* Nome\n*[2]* A cada quanto tempo\n*[3]* Última dose\n*[4]* Dose\n*[5]* De / até quando avisar'
                : '*[1]* Nome\n*[2]* Horários\n*[3]* Dose\n*[4]* De / até quando avisar', target.kind === 'APPOINTMENT'
              ? '*[1]* Name/reason\n*[2]* Date and time\n*[3]* Advance notice\n*[4]* From / until when to remind'
              : target.scheduleKind === 'INTERVAL'
                ? '*[1]* Name\n*[2]* How often\n*[3]* Last dose\n*[4]* Dose\n*[5]* From / until when to remind'
                : '*[1]* Name\n*[2]* Times\n*[3]* Dose\n*[4]* From / until when to remind');
          return {
            replyText:
              T(`✏️ *Editando:* ${MedicationReminderService.describeDraft(editDraft)}\n\n` +
              `¿Qué querés cambiar?\n${opts}\n\n_Escribí *CANCELAR* para dejarlo como está._`, `✏️ *Editando:* ${MedicationReminderService.describeDraft(editDraft)}\n\n` +
              `O que você quer mudar?\n${opts}\n\n_Digite *CANCELAR* para deixar como está._`, `✏️ *Editing:* ${MedicationReminderService.describeDraft(editDraft)}\n\n` +
              `What do you want to change?\n${opts}\n\n_Type *CANCEL* to leave it as is._`),
          };
        }

        // agregar (texto tecleado o transcripto de audio) → se interpreta con la IA
        // de Niro (+ regex de respaldo) y se pasa al diálogo guiado / confirmación.
        if (cleanText && !/^\d{1,2}$/.test(cleanText)) {
          if (isAck(cleanText)) return { replyText: '👍\n\n' + showList() };
          if (isSmallTalk(cleanText)) return { replyText: showList() };
          // ¿Es una consulta ("¿qué cita tengo?", "¿cuál es mi próxima toma?")? Respondela.
          const q = await MedicationReminderService.answerQuery(user.id, cleanText, lang);
          if (q) return { replyText: q };
          // En [6] todo lo que se dicta es una cita ("Cardiólogo el 20/10 a las 10").
          const parsed = await MedicationReminderService.parseReminderRequest(
            apptMode && !/\b(turno|cita|consulta)\b/i.test(cleanText) ? `turno ${cleanText}` : cleanText
          );
          if (apptMode && parsed.kind !== 'APPOINTMENT') {
            parsed.kind = 'APPOINTMENT';
            if (parsed.medication && !parsed.whenAt) parsed.medication = cleanText.trim().slice(0, 80);
          }
          // Si no salió nada estructurado pero el texto parece un nombre de fármaco
          // (una o dos palabras, sin verbos de pedido ni saludos), lo tomamos como el nombre.
          if (
            !parsed.medication && !parsed.whenAt && !parsed.times?.length && !parsed.intervalHours &&
            parsed.kind === 'MED' &&
            /^[\p{L}][\p{L}\s.\-]{2,40}$/u.test(cleanText.trim()) &&
            !/\b(quiero|recuerd|recorda|recu[eé]rd|tomar|tomo|pastilla|medicament|remedio|alarma|avis|cada|hora|gracias|dale|listo|s[ií]|no|buenas?|hola|ok)\b/i.test(lc)
          ) {
            parsed.medication = cleanText.trim().slice(0, 80);
          }
          return advanceRemind(parsed);
        }

        return { replyText: showList() };
      }

      // ---- Pasos del diálogo guiado de recordatorios / turnos ----
      if (subMode.startsWith('ACTIVE_REMIND_')) {
        const draft: Partial<ReminderDraft> = { ...(getTempData().rdraft || {}) };

        // Último recurso cuando la regex del paso NO entendió la respuesta: se la
        // pasa a la IA (el mismo extractor que ya usa el pedido inicial de
        // recordatorio) y se toma SOLO el campo de este paso puntual — no pisa
        // nada más del borrador. Se llama recién después de que la regex ya
        // falló, así que el camino feliz sigue siendo 100% regex e instantáneo;
        // esto solo entra a jugar ante una frase rara que el patrón fijo no cubre.
        const aiAssistStep = async (step: string, text: string): Promise<boolean> => {
          if (!NiroService.enabled || text.trim().length < 2) return false;
          const guess = await MedicationReminderService.parseReminderRequest(text);
          switch (step) {
            case 'name':
              if (guess.medication) {
                draft.medication = guess.medication;
                return true;
              }
              return false;
            case 'sched':
              if (guess.scheduleKind === 'INTERVAL' && guess.intervalHours) {
                draft.scheduleKind = 'INTERVAL';
                draft.intervalHours = guess.intervalHours;
                draft.times = [];
                return true;
              }
              if (guess.scheduleKind === 'CLOCK' && guess.times?.length) {
                draft.scheduleKind = 'CLOCK';
                draft.times = guess.times;
                draft.intervalHours = undefined;
                return true;
              }
              return false;
            case 'when':
              if (guess.whenAt) {
                draft.whenAt = guess.whenAt;
                draft.whenPendingDate = undefined;
                return true;
              }
              return false;
            case 'lead':
              if (guess.leadMinutes !== undefined && guess.leadMinutes !== null && guess.leadMinutes >= 1) {
                draft.leadMinutes = guess.leadMinutes;
                return true;
              }
              return false;
            default:
              return false;
          }
        };

        // "gracias" / "ok" / "dale" en medio del diálogo guiado: no es una
        // respuesta al paso → se acusa amable y se mantiene el estado (sin
        // volcar listas ni tirar "no entendí").
        // En RANGE/LEAD "dale/ok/listo" SÍ responde el paso (= "lo normal").
        if (state !== 'ACTIVE_REMIND_CONFIRM' && !(['ACTIVE_REMIND_RANGE', 'ACTIVE_REMIND_LEAD', 'ACTIVE_REMIND_DOSE'].includes(state) && !/graci|aguyj|aguij|obrigad|thank/i.test(norm(cleanText))) && (isAck(cleanText) || /^[\u{1F44D}\u{1F64F}\u{1F44C}✅😊🙂]+$/u.test(cleanText.trim()))) {
          const isThanks = /graci|aguyj|aguij|obrigad|valeu|thank|thx/i.test(norm(cleanText));
          return {
            replyText:
              T((isThanks ? '¡De nada! 🙂' : '👍') +
              '\n_Seguí cuando quieras, o escribí *LISTO* para volver al menú._', (isThanks ? 'De nada! 🙂' : '👍') +
              '\n_Continue quando quiser, ou digite *PRONTO* para voltar ao menu._', (isThanks ? 'You\'re welcome! 🙂' : '👍') +
              '\n_Go on whenever you like, or type *DONE* to go back to the menu._'),
          };
        }

        // ¿Es una consulta metida en medio del diálogo guiado ("¿tengo algún turno
        // reservado?", "¿qué medicación estoy tomando?") en vez de la respuesta al
        // paso pendiente? Antes esto SIEMPRE caía en "no entendí" porque el parser
        // del paso (horario/nombre/dosis/etc.) trataba de leer la pregunta como si
        // fuera el dato que pidió — ahora se responde directo. NO se repite el menú
        // de opciones del paso pendiente (eso solo confundía: "pregunté otra cosa,
        // ¿por qué me tira un menú de horarios?") — un aviso al pie, sin presionar,
        // alcanza para que sepa que el borrador sigue ahí si quiere retomarlo.
        if (state !== 'ACTIVE_REMIND_CONFIRM' && cleanText && !msg.mediaBuffer) {
          const midQuery = await MedicationReminderService.answerQuery(user.id, cleanText, lang);
          if (midQuery) {
            const label = pendingStepLabel(state, lang);
            const lower = label.charAt(0).toLowerCase() + label.slice(1);
            return {
              replyText: T(`${midQuery}\n\n_(Seguís cargando algo pendiente — ${lower} cuando quieras, o escribí *LISTO* para dejarlo.)_`, `${midQuery}\n\n_(Você ainda tem algo pendente — ${lower} quando quiser, ou digite *PRONTO* para deixar de lado.)_`, `${midQuery}\n\n_(You still have something pending — ${lower} whenever you like, or type *DONE* to drop it.)_`),
            };
          }
        }

        if (state === 'ACTIVE_REMIND_EDIT_PICK') {
          if (/^(cancelar|cancel|no|listo)$/i.test(norm(cleanText))) {
            await updateState(reminderHome(draft.kind), { rdraft: null });
            return { replyText: T(`👍 No cambié nada. Escribí *VER* para ver ${draft.kind === 'APPOINTMENT' ? 'tus citas' : 'tus recordatorios de medicación'}.`, `👍 Não mudei nada. Digite *VER* para ver ${draft.kind === 'APPOINTMENT' ? 'suas consultas' : 'seus lembretes de medicação'}.`, `👍 I didn't change anything. Type *VIEW* to see ${draft.kind === 'APPOINTMENT' ? 'your appointments' : 'your medication reminders'}.`) };
          }
          const isAppt = draft.kind === 'APPOINTMENT';
          const fieldMap: Record<string, string> = isAppt
            ? { '1': 'ACTIVE_REMIND_NAME', '2': 'ACTIVE_REMIND_WHEN', '3': 'ACTIVE_REMIND_LEAD', '4': 'ACTIVE_REMIND_RANGE' }
            : draft.scheduleKind === 'INTERVAL'
              ? { '1': 'ACTIVE_REMIND_NAME', '2': 'ACTIVE_REMIND_SCHED', '3': 'ACTIVE_REMIND_LAST', '4': 'ACTIVE_REMIND_DOSE', '5': 'ACTIVE_REMIND_RANGE' }
              : { '1': 'ACTIVE_REMIND_NAME', '2': 'ACTIVE_REMIND_SCHED', '3': 'ACTIVE_REMIND_DOSE', '4': 'ACTIVE_REMIND_RANGE' };
          const target = fieldMap[cleanText.trim()];
          if (!target) {
            return { replyText: T(`😕 Respondé con el número (*${Object.keys(fieldMap).join('*, *')}*) de lo que querés cambiar, o *CANCELAR*.`, `😕 Responda com o número (*${Object.keys(fieldMap).join('*, *')}*) do que você quer mudar, ou *CANCELAR*.`, `😕 Reply with the number (*${Object.keys(fieldMap).join('*, *')}*) of what you want to change, or *CANCEL*.`) };
          }
          const stepKey = Object.keys(REMIND_STATE).find((k) => REMIND_STATE[k] === target) || '';
          await updateState(target, { rdraft: draft });
          return { replyText: remindQuestion(stepKey, draft) };
        }

        if (state === 'ACTIVE_REMIND_NAME') {
          const name = cleanText.replace(/^(se llama|es|el|la|un[ao]?|para)\s+/i, '').trim();
          if (name.length < 2) return { replyText: remindQuestion('name', draft) };
          draft.medication = name.slice(0, 80);
          return advanceRemind(draft);
        }

        if (state === 'ACTIVE_REMIND_SCHED') {
          const opt: Record<string, number> = { '1': 2, '2': 4, '3': 6, '4': 8, '5': 12 };
          if (opt[cleanText]) {
            draft.scheduleKind = 'INTERVAL';
            draft.intervalHours = opt[cleanText];
            draft.times = [];
            return advanceRemind(draft);
          }
          // "cada 6 horas", "cada 12 hs", "cada 2 días", "cada tres horas", "36 horas"… cualquier número.
          const ivh = MedicationReminderService.parseInterval(lc) ?? MedicationReminderService.parseInterval(`cada ${lc}`);
          if (ivh) {
            draft.scheduleKind = 'INTERVAL';
            draft.intervalHours = ivh;
            draft.times = [];
            return advanceRemind(draft);
          }
          // "1 comprimido" / "2 pastillas" / "500 mg" acá es la DOSIS, no un horario:
          // antes quedaba como "a la 01:00". Se guarda como dosis y se repregunta.
          if (/^\s*(\d+(?:[.,]\d+)?|un[ao]?|dos|tres|media|uma?)\s*(comprimidos?|pastillas?|tabletas?|c[aá]psulas?|mg|ml|gotas?|cucharadas?|cucharaditas?|sobres?|puffs?|inhalaciones?|ampollas?|unidades?|ui|pills?|tablets?|drops?|capsules?)\b/i.test(cleanText)) {
            draft.dose = cleanText.trim().slice(0, 60);
            await updateState('ACTIVE_REMIND_SCHED', { rdraft: draft });
            return { replyText: T(`👍 Anoté la dosis: *${draft.dose}*.\n\n¿*Cada cuánto* lo tomás? Respondé *1*–*5* o escribí los horarios (ej: _"cada 8 horas"_ o _"08:00 y 20:00"_).`, `👍 Anotei a dose: *${draft.dose}*.\n\n*De quanto em quanto* você toma? Responda *1*–*5* ou digite os horários (ex: _"a cada 8 horas"_ ou _"08:00 e 20:00"_).`, `👍 Got the dose: *${draft.dose}*.\n\n*How often* do you take it? Reply *1*–*5* or type the times (e.g. _"every 8 hours"_ or _"08:00 and 20:00"_).`) };
          }
          const times = parseTimesLoose(cleanText);
          if (times.length) {
            draft.scheduleKind = 'CLOCK';
            draft.times = times;
            draft.intervalHours = undefined;
            return advanceRemind(draft);
          }
          if (await aiAssistStep('sched', cleanText)) return advanceRemind(draft);
          return { replyText: T('😕 No entendí. Respondé *1*–*5*, o escribí los horarios (ej: _"08:00 y 20:00"_).', '😕 Não entendi. Responda *1*–*5*, ou digite os horários (ex: _"08:00 e 20:00"_).', '😕 I didn\'t understand. Reply *1*–*5*, or type the times (e.g. _"08:00 and 20:00"_).') };
        }

        if (state === 'ACTIVE_REMIND_LAST') {
          draft.anchorAt = MedicationReminderService.resolveLastTaken(cleanText).toISOString();
          return advanceRemind(draft);
        }

        if (state === 'ACTIVE_REMIND_DOSE') {
          // "nada" / "no" / "sí" / "ok" / "dale" → sin dosis (no lo tomamos literal).
          draft.dose = /^(nada|no|no\s+aplica|ningun[ao]?|omitir|skip|-|s[ií]|sim|yes|ok+|okay|dale|listo|pronto|done|sin\s+dosis|none|nao|não|nenhuma?)$/i.test(cleanText.trim())
            ? null
            : cleanText.trim().slice(0, 60) || null;
          return advanceRemind(draft);
        }

        // Vigencia del recordatorio: desde cuándo empieza a avisar y cuándo para solo.
        if (state === 'ACTIVE_REMIND_RANGE') {
          draft.rangeAsked = true;
          // PT/EN → el vocabulario que entienden los parsers de fechas (español).
          const MONTHS: Record<string, string> = {
            january: 'enero', janeiro: 'enero', february: 'febrero', fevereiro: 'febrero', march: 'marzo', marco: 'marzo', 'março': 'marzo',
            april: 'abril', may: 'mayo', maio: 'mayo', june: 'junio', junho: 'junio', july: 'julio', julho: 'julio', august: 'agosto',
            september: 'septiembre', setembro: 'septiembre', october: 'octubre', outubro: 'octubre', november: 'noviembre', novembro: 'noviembre',
            december: 'diciembre', dezembro: 'diciembre',
          };
          const txt = cleanText
            .trim()
            .toLowerCase()
            .replace(/\b(sempre|always|forever|ongoing|permanent)\b/g, 'siempre')
            .replace(/^(pronto|done|usual|normal)$/, 'listo')
            .replace(/\b(hoje|today)\b/g, 'hoy')
            .replace(/\b(starting|a partir de|from)\b/g, 'desde')
            .replace(/\b(until|till|até|ate)\b/g, 'hasta')
            .replace(/\bfor\b|\bdurante\b/g, 'por')
            .replace(/\bdays?\b|\bdias\b/g, 'días')
            .replace(/\bweeks?\b/g, 'semanas')
            .replace(/\bmonths?\b|\bmeses\b/g, 'meses')
            .replace(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s+(to|a)\s+(\d{1,2}\/\d{1,2})/g, '$1 al $3')
            .replace(/\b(january|janeiro|february|fevereiro|march|março|marco|april|may|maio|june|junho|july|julho|august|september|setembro|october|outubro|november|novembro|december|dezembro)\b/g, (m) => MONTHS[m] || m);
          // En una cita, "LISTO" = lo normal (avisa hasta el turno y después para
          // solo, porque el cron la desactiva al pasar la hora). En medicación,
          // "SIEMPRE" = tratamiento sin fecha de corte.
          if (/^(siempre|permanente|sin\s*(fecha|fin|limite)|indefinido|todo\s*el\s*tiempo|para\s*siempre|no\s*se[ck]?|listo|normal|lo\s*normal|como\s*siempre|dale|ok|okey|okay|si|sim|yes|bueno|esta\s*bien|perfecto|de\s*acuerdo)$/i.test(norm(txt))) {
            draft.startsAt = undefined;
            draft.endsAt = undefined;
            return advanceRemind(draft);
          }
          // "por 7 días" / "durante 2 semanas" — misma lectura que en texto libre.
          const dur = parseTreatmentEnd(txt);
          if (dur) {
            draft.endsAt = dur.toISOString();
            return advanceRemind(draft);
          }
          const range = parseDateRange(txt);
          if (!range || (!range.fromYmd && !range.toYmd)) {
            draft.rangeAsked = false;
            return {
              replyText:
                T(`😕 No entendí las fechas.\n\n` +
                (draft.kind === 'APPOINTMENT'
                  ? `Probá con _"del 01/10/2026 al 14/10/2026"_ o _"hasta el 14 de octubre"_.\n_O escribí *LISTO* para los avisos normales._`
                  : `Probá con _"desde hoy por 7 días"_, _"del 01/10/2026 al 31/10/2026"_ o _"hasta el 30 de abril"_.\n_O escribí *SIEMPRE* si no tiene fecha de fin._`), `😕 Não entendi as datas.\n\n` +
                (draft.kind === 'APPOINTMENT'
                  ? `Tente _"de 01/10/2026 a 14/10/2026"_ ou _"até 14 de outubro"_.\n_Ou digite *PRONTO* para os avisos normais._`
                  : `Tente _"a partir de hoje por 7 dias"_, _"de 01/10/2026 a 31/10/2026"_ ou _"até 30 de abril"_.\n_Ou digite *SEMPRE* se não tiver data de término._`), `😕 I didn't understand the dates.\n\n` +
                (draft.kind === 'APPOINTMENT'
                  ? `Try _"from 01/10/2026 to 14/10/2026"_ or _"until October 14"_.\n_Or type *DONE* for the usual reminders._`
                  : `Try _"starting today for 7 days"_, _"from 01/10/2026 to 31/10/2026"_ or _"until April 30"_.\n_Or type *ALWAYS* if it has no end date._`)),
            };
          }
          draft.startsAt = range.fromYmd ? ymdToDate(range.fromYmd).toISOString() : undefined;
          draft.endsAt = range.toYmd ? ymdToDate(range.toYmd, true).toISOString() : undefined;
          return advanceRemind(draft);
        }

        if (state === 'ACTIVE_REMIND_WHEN') {
          // Camino feliz: fecha + hora juntas en una frase reconocible.
          const appt = MedicationReminderService.parseAppointment(/\b(turno|cita|consulta)\b/i.test(lc) ? cleanText : `turno ${cleanText}`);
          if (appt) {
            draft.whenAt = appt.whenAt.toISOString();
            draft.whenPendingDate = undefined;
            if (!draft.medication || draft.medication === 'Consulta médica') draft.medication = appt.note;
            return advanceRemind(draft);
          }
          // Ya teníamos la FECHA y estábamos esperando la HORA → combinamos.
          if (draft.whenPendingDate) {
            const clk = MedicationReminderService.extractClock(cleanText);
            if (clk) {
              draft.whenAt = new Date(`${draft.whenPendingDate}T${clk}:00-03:00`).toISOString();
              draft.whenPendingDate = undefined;
              return advanceRemind(draft);
            }
            return { replyText: T('📅 ¿A qué hora? (ej: _"14:30"_, _"3 de la tarde"_, _"9hs"_)', '📅 Que horas? (ex: _"14:30"_, _"3 da tarde"_, _"9h"_)', '📅 What time? (e.g. _"14:30"_, _"3 pm"_, _"9am"_)') };
          }
          // Tolerante: quizá dio solo la hora, solo la fecha, "3 de la tarde", "15hs", "el 20".
          const w = MedicationReminderService.resolveWhen(cleanText);
          if (w.whenAt) {
            draft.whenAt = w.whenAt.toISOString();
            draft.whenPendingDate = undefined;
            return advanceRemind(draft);
          }
          if (w.hadDate && !w.hadTime && w.dateKey) {
            draft.whenPendingDate = w.dateKey;
            await updateState('ACTIVE_REMIND_WHEN', { rdraft: draft });
            const dm = w.dateKey.split('-');
            return { replyText: T(`📅 Anotado el *${dm[2]}/${dm[1]}*. ¿A qué hora? (ej: _"14:30"_, _"3 de la tarde"_)`, `📅 Anotado: dia *${dm[2]}/${dm[1]}*. Que horas? (ex: _"14:30"_, _"3 da tarde"_)`, `📅 Got it: *${dm[2]}/${dm[1]}*. What time? (e.g. _"14:30"_, _"3 pm"_)`) };
          }
          if (w.hadTime && !w.hadDate) {
            // (no debería pasar: resolveWhen asume hoy) — pedimos la fecha
            return { replyText: T('📅 ¿Qué día? (ej: _"mañana"_, _"el 20/10"_, _"el viernes"_)', '📅 Que dia? (ex: _"amanhã"_, _"dia 20/10"_, _"na sexta"_)', '📅 What day? (e.g. _"tomorrow"_, _"on 20/10"_, _"on Friday"_)') };
          }
          if (await aiAssistStep('when', cleanText)) return advanceRemind(draft);
          return { replyText: T('📅 No entendí la fecha/hora. Probá: _"mañana 9:00"_, _"15/10 a las 14:30"_, _"el lunes 10:00"_, _"hoy a las 3 de la tarde"_.', '📅 Não entendi a data/hora. Tente: _"amanhã 9:00"_, _"15/10 às 14:30"_, _"segunda 10:00"_, _"hoje às 3 da tarde"_.', '📅 I didn\'t understand the date/time. Try: _"tomorrow 9:00"_, _"15/10 at 14:30"_, _"Monday 10:00"_, _"today at 3 pm"_.') };
        }

        if (state === 'ACTIVE_REMIND_LEAD') {
          // PT/EN → las palabras que entiende el parser ("30 minutes before",
          // "meia hora antes", "1 day before" / "um dia antes").
          const lcL = lc
            .replace(/\bminutes?\b/g, 'minutos').replace(/\bhours\b/g, 'horas').replace(/\bhour\b/g, 'hora').replace(/\bbefore\b|\bprior\b/g, 'antes')
            .replace(/\bmeia\b|\bhalf an?\b|\bhalf\b/g, 'media').replace(/\b(um|one|a)\s+(dia|day)\b/g, 'un dia').replace(/\bdays\b/g, 'dias').replace(/\bday\b/g, 'dia')
            .replace(/^(pronto|done|ok|okay)$/, 'listo');
          // "listo"/"default"/"lo que sea"/"da igual"... = sin preferencia → 30 min.
          if (/^(listo|dale|ok|okey|okay|pronto|done|default|normal|lo normal|lo que sea|da igual|cualquiera|no se|no s[eé]|vos decid[ií]s|cualquier cosa|est[aá]ndar|as[ií] est[aá] bien|vos eleg[ií]|no importa)$/.test(lcL)) {
            draft.leadMinutes = 30;
            return advanceRemind(draft);
          }
          const opt: Record<string, number> = { '1': 60, '2': 120, '3': 180, '4': 1440 };
          let mins = opt[cleanText];
          if (!mins) {
            if (/\bmedia\s+hora\b/.test(lcL)) mins = 30;
            else if (/\b(un|1)\s*d[ií]a\b/.test(lcL)) mins = 1440;
            else {
              // Antes solo aceptaba dígitos ("2 horas") — "dos horas"/"tres minutos"
              // (números escritos, muy comunes al hablar) no matcheaban nada.
              const numWord = '(un[ao]?s?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|\\d+(?:[.,]\\d+)?)';
              // Si el mensaje dice "antes" en algún lado, exigir que el número esté
              // PEGADO a esa palabra — si no, "voy a tener el turno a las 23 horas...
              // avisame dos minutos antes" agarraba el "23" (la hora del turno) en vez
              // del "dos" real, porque cualquier N+unidad suelto calificaba igual.
              // Sin "antes" en el mensaje (respuesta corta y directa, "2 horas"),
              // no hace falta exigirlo.
              const hasAntes = /\bantes\b/.test(lcL);
              let h = lcL.match(new RegExp(`${numWord}\\s*(h|hora|horas)${hasAntes ? '\\s+antes\\b' : '\\b'}`));
              let mm = lcL.match(new RegExp(`${numWord}\\s*(min|minuto|minutos)${hasAntes ? '\\s+antes\\b' : '\\b'}`));
              if (h) mins = Math.round(toNum(h[1]) * 60);
              else if (mm) mins = Math.round(toNum(mm[1]));
            }
          }
          if (!mins || mins > 10080) {
            if (await aiAssistStep('lead', cleanText)) return advanceRemind(draft);
            return { replyText: remindQuestion('lead', draft) };
          }
          draft.leadMinutes = mins;
          return advanceRemind(draft);
        }

        if (state === 'ACTIVE_REMIND_CONFIRM') {
          if (isNegative(cleanText)) {
            await updateState(reminderHome(draft.kind), { rdraft: null });
            return { replyText: T(`👍 Descartado. Dictame de nuevo ${draft.kind === 'APPOINTMENT' ? 'la cita' : 'el medicamento y su horario'}, o *LISTO* para volver al menú.`, `👍 Descartado. Me dite de novo ${draft.kind === 'APPOINTMENT' ? 'a consulta' : 'o medicamento e o horário'}, ou *PRONTO* para voltar ao menu.`, `👍 Discarded. Tell me again ${draft.kind === 'APPOINTMENT' ? 'the appointment' : 'the medication and its schedule'}, or *DONE* to go back to the menu.`) };
          }
          if (!isAffirmative(cleanText)) {
            // ¿Una consulta en medio de la confirmación? Respondela sin perder el borrador.
            const q2 = await MedicationReminderService.answerQuery(user.id, cleanText, lang);
            if (q2) {
              return {
                replyText:
                  T(`${q2}\n\n———\n📋 *Y tu recordatorio pendiente de confirmar:*\n${MedicationReminderService.describeDraft(draft)}\n*[1]* Sí, guardar   *[2]* No`, `${q2}\n\n———\n📋 *E seu lembrete pendente de confirmação:*\n${MedicationReminderService.describeDraft(draft)}\n*[1]* Sim, salvar   *[2]* Não`, `${q2}\n\n———\n📋 *And your reminder pending confirmation:*\n${MedicationReminderService.describeDraft(draft)}\n*[1]* Yes, save   *[2]* No`),
              };
            }
            return {
              replyText:
                T(`📋 *Confirmá ${draft.kind === 'APPOINTMENT' ? 'la cita' : 'el recordatorio de medicación'}:*\n\n${MedicationReminderService.describeDraft(draft)}\n\n*[1]* Sí, guardar   *[2]* No`, `📋 *Confirme ${draft.kind === 'APPOINTMENT' ? 'a consulta' : 'o lembrete de medicação'}:*\n\n${MedicationReminderService.describeDraft(draft)}\n\n*[1]* Sim, salvar   *[2]* Não`, `📋 *Confirm ${draft.kind === 'APPOINTMENT' ? 'the appointment' : 'the medication reminder'}:*\n\n${MedicationReminderService.describeDraft(draft)}\n\n*[1]* Yes, save   *[2]* No`),
            };
          }
          if (draft.id) {
            // Cita reservada con un doctor del catálogo: el horario lo maneja la
            // reserva (agenda del doctor). Antes "editar → fecha y hora" movía solo
            // el recordatorio: el turno viejo seguía ocupado y el doctor no se enteraba.
            const linkedAppt = await AppointmentService.activeForReminder(draft.id);
            if (linkedAppt) {
              const cur = await prisma.medicationReminder.findUnique({ where: { id: draft.id }, select: { whenAt: true } });
              const newWhen = draft.whenAt ? new Date(draft.whenAt) : null;
              if (cur?.whenAt && newWhen && !isNaN(newWhen.getTime()) && Math.abs(newWhen.getTime() - cur.whenAt.getTime()) > 60_000) {
                await updateState(reminderHome(draft.kind), { rdraft: null });
                return {
                  replyText: T(
                    `🩺 Esa cita es una *reserva con un doctor*: el horario no se puede mover desde acá.\n\nPara cambiarlo, cancelala (*BORRAR* y su número) y reservá otro horario desde la opción *[6]*.`,
                    `🩺 Essa consulta é uma *reserva com um médico*: o horário não pode ser mudado por aqui.\n\nPara mudar, cancele (*BORRAR* e o número) e agende outro horário pela opção *[6]*.`,
                    `🩺 That appointment is a *booking with a doctor*: its time can't be moved from here.\n\nTo change it, cancel it (*DELETE* and its number) and book another slot from option *[6]*.`
                  ),
                };
              }
            }
            // Modo edición: se actualiza el registro existente, no se crea uno nuevo.
            await MedicationReminderService.updateFromDraft(draft.id, draft);
            await updateState(reminderHome(draft.kind), { rdraft: null });
            return {
              replyText:
                `✅ *Actualizado.*\n\n${MedicationReminderService.describeDraft(draft)}\n\n` +
                `_${tr(`*VER* para ver ${draft.kind === 'APPOINTMENT' ? 'tus citas' : 'tus recordatorios de medicación'}, o *LISTO* para el menú.`, '*VER* rehecha hag̃ua opavave.', `*VER* para ver ${draft.kind === 'APPOINTMENT' ? 'suas consultas' : 'seus lembretes de medicação'}, ou *PRONTO* para o menu.`, `*VIEW* to see ${draft.kind === 'APPOINTMENT' ? 'your appointments' : 'your medication reminders'}, or *DONE* for the menu.`)}_`,
            };
          }
          await MedicationReminderService.createFromDraft(user.id, draft);
          // Quedamos en el submenú de recordatorios (para "borrar N" / "pausar N" /
          // agregar otro). "1-8" / "menu" / "perfil" salen solos; "LISTO" vuelve al menú.
          await updateState(reminderHome(draft.kind), { rdraft: null });
          const conflicts =
            draft.kind === 'MED'
              ? medicationConflicts([{ name: draft.medication || '', source: 'manual', addedAt: '' }], user.severeAllergies, user.contraindicatedMeds)
              : [];
          const dur = T(draft.endsAt
            ? ` Se desactiva solo el ${new Date(draft.endsAt).toLocaleDateString('es-PY', { timeZone: config.timezone, day: '2-digit', month: '2-digit' })}.`
            : '', draft.endsAt
            ? ` Ele se desativa sozinho em ${new Date(draft.endsAt).toLocaleDateString('pt-BR', { timeZone: config.timezone, day: '2-digit', month: '2-digit' })}.`
            : '', draft.endsAt
            ? ` It turns off automatically on ${new Date(draft.endsAt).toLocaleDateString('en-GB', { timeZone: config.timezone, day: '2-digit', month: '2-digit' })}.`
            : '');
          const howMed =
            T(draft.scheduleKind === 'INTERVAL'
              ? `Te aviso ${MedicationReminderService.leadLabel(draft.leadMinutes ?? 10)} antes y a la hora. Cuando la tomes escribí *YA TOMÉ* y recalculo la próxima.${dur}`
              : `Te aviso ${MedicationReminderService.leadLabel(draft.leadMinutes ?? 10)} antes y a la hora, todos los días.${dur}`, draft.scheduleKind === 'INTERVAL'
              ? `Vou te avisar ${MedicationReminderService.leadLabel(draft.leadMinutes ?? 10)} antes e na hora. Quando tomar, digite *JÁ TOMEI* e eu recalculo a próxima.${dur}`
              : `Vou te avisar ${MedicationReminderService.leadLabel(draft.leadMinutes ?? 10)} antes e na hora, todos os dias.${dur}`, draft.scheduleKind === 'INTERVAL'
              ? `I'll remind you ${MedicationReminderService.leadLabel(draft.leadMinutes ?? 10)} before and right on time. When you take it, type *I TOOK IT* and I'll recalculate the next one.${dur}`
              : `I'll remind you ${MedicationReminderService.leadLabel(draft.leadMinutes ?? 10)} before and right on time, every day.${dur}`);
          const apptLead = draft.leadMinutes ?? 60;
          const how =
            T(draft.kind === 'APPOINTMENT'
              ? apptLead > 10
                ? `Te aviso ${MedicationReminderService.leadLabel(apptLead)} antes, y de nuevo 10 minutos antes.`
                : `Te aviso ${MedicationReminderService.leadLabel(apptLead)} antes.`
              : howMed, draft.kind === 'APPOINTMENT'
              ? apptLead > 10
                ? `Vou te avisar ${MedicationReminderService.leadLabel(apptLead)} antes, e de novo 10 minutos antes.`
                : `Vou te avisar ${MedicationReminderService.leadLabel(apptLead)} antes.`
              : howMed, draft.kind === 'APPOINTMENT'
              ? apptLead > 10
                ? `I'll remind you ${MedicationReminderService.leadLabel(apptLead)} before, and again 10 minutes before.`
                : `I'll remind you ${MedicationReminderService.leadLabel(apptLead)} before.`
              : howMed);
          return {
            replyText:
              T(`✅ *¡Guardado en tu bóveda!*\n\n${MedicationReminderService.describeDraft(draft)}\n${how}\n` +
              (conflicts.length ? `\n⚠️ ${conflicts.map((c) => `• ${c}`).join('\n')}\n` : '') +
              `\n_${tr(
                draft.kind === 'APPOINTMENT'
                  ? 'Dictame otra cita, escribí *VER* para ver todas tus citas, o *LISTO* para volver al menú.'
                  : 'Dictame otro medicamento, escribí *VER* para ver todos tus recordatorios de medicación, o *LISTO* para volver al menú.',
                'Emoĩ ambue, ehai *VER* rehecha hag̃ua opavave, térã *LISTO*.', draft.kind === 'APPOINTMENT'
                  ? 'Dite outra consulta, escreva *VER* para ver todas as suas consultas, ou *PRONTO* para voltar ao menu.'
                  : 'Dite outro medicamento, escreva *VER* para ver todos os seus lembretes de medicação, ou *PRONTO* para voltar ao menu.', draft.kind === 'APPOINTMENT'
                  ? 'Dictate another appointment, type *VIEW* to see all your appointments, or *DONE* to go back to the menu.'
                  : 'Dictate another medication, type *VIEW* to see all your medication reminders, or *DONE* to go back to the menu.'
              )}_`, `✅ *Salvo no seu cofre!*\n\n${MedicationReminderService.describeDraft(draft)}\n${how}\n` +
              (conflicts.length ? `\n⚠️ ${conflicts.map((c) => `• ${c}`).join('\n')}\n` : '') +
              `\n_${tr(
                draft.kind === 'APPOINTMENT'
                  ? 'Dictame otra cita, escribí *VER* para ver todas tus citas, o *LISTO* para volver al menú.'
                  : 'Dictame otro medicamento, escribí *VER* para ver todos tus recordatorios de medicación, o *LISTO* para volver al menú.',
                'Emoĩ ambue, ehai *VER* rehecha hag̃ua opavave, térã *LISTO*.', draft.kind === 'APPOINTMENT'
                  ? 'Dite outra consulta, escreva *VER* para ver todas as suas consultas, ou *PRONTO* para voltar ao menu.'
                  : 'Dite outro medicamento, escreva *VER* para ver todos os seus lembretes de medicação, ou *PRONTO* para voltar ao menu.', draft.kind === 'APPOINTMENT'
                  ? 'Dictate another appointment, type *VIEW* to see all your appointments, or *DONE* to go back to the menu.'
                  : 'Dictate another medication, type *VIEW* to see all your medication reminders, or *DONE* to go back to the menu.'
              )}_`, `✅ *Saved to your vault!*\n\n${MedicationReminderService.describeDraft(draft)}\n${how}\n` +
              (conflicts.length ? `\n⚠️ ${conflicts.map((c) => `• ${c}`).join('\n')}\n` : '') +
              `\n_${tr(
                draft.kind === 'APPOINTMENT'
                  ? 'Dictame otra cita, escribí *VER* para ver todas tus citas, o *LISTO* para volver al menú.'
                  : 'Dictame otro medicamento, escribí *VER* para ver todos tus recordatorios de medicación, o *LISTO* para volver al menú.',
                'Emoĩ ambue, ehai *VER* rehecha hag̃ua opavave, térã *LISTO*.', draft.kind === 'APPOINTMENT'
                  ? 'Dite outra consulta, escreva *VER* para ver todas as suas consultas, ou *PRONTO* para voltar ao menu.'
                  : 'Dite outro medicamento, escreva *VER* para ver todos os seus lembretes de medicação, ou *PRONTO* para voltar ao menu.', draft.kind === 'APPOINTMENT'
                  ? 'Dictate another appointment, type *VIEW* to see all your appointments, or *DONE* to go back to the menu.'
                  : 'Dictate another medication, type *VIEW* to see all your medication reminders, or *DONE* to go back to the menu.'
              )}_`),
          };
        }

        // Estado ACTIVE_REMIND_* desconocido → reencauzar
        return advanceRemind(draft);
      }

      // Helper: Menú estructurado de edición de datos de perfil
      const getEditMenuText = async (): Promise<string> => {
        const contact = await prisma.emergencyContact.findFirst({
          where: { userId: user.id },
          orderBy: { isPrimary: 'desc' },
        });

        return T((
          `✏️ *Modificación de Datos de Perfil*\n\n` +
          `¿Qué dato querés modificar?\n\n` +
          `*[1]* 👥 *Contacto de Emergencia*\n` +
          (contact ? `   _Actual: ${contact.fullName} (${contact.phoneNumber})_\n` : '') +
          `*[2]* 📧 *Correo Electrónico*\n` +
          `*[3]* 📍 *Dirección / Domicilio*\n` +
          `*[4]* ⚠️ *Alergias Severas*\n` +
          `*[5]* 🩺 *Condiciones Médicas*\n` +
          `*[6]* 👤 *Nombre Completo o Cédula*\n` +
          `*[7]* 🩸 *Grupo Sanguíneo*\n` +
          `*[8]* ✍️ *Otro cambio libre*\n` +
          `*[9]* 🗑️ *Borrar un estudio o una receta*\n` +
          `*[10]* 💊 *Quitar un medicamento de mi lista*\n\n` +
          `👉 *Elegí una opción (1 al 10)* o decime directamente qué querés cambiar o borrar (también podés mandar un audio).\n` +
          `_Escribí *SALIR* para volver al menú principal._`
        ), (
          `✏️ *Alteração de Dados do Perfil*\n\n` +
          `Qual dado você quer alterar?\n\n` +
          `*[1]* 👥 *Contato de Emergência*\n` +
          (contact ? `   _Atual: ${contact.fullName} (${contact.phoneNumber})_\n` : '') +
          `*[2]* 📧 *E-mail*\n` +
          `*[3]* 📍 *Endereço / Domicílio*\n` +
          `*[4]* ⚠️ *Alergias Graves*\n` +
          `*[5]* 🩺 *Condições Médicas*\n` +
          `*[6]* 👤 *Nome Completo ou Documento*\n` +
          `*[7]* 🩸 *Tipo Sanguíneo*\n` +
          `*[8]* ✍️ *Outra alteração livre*\n` +
          `*[9]* 🗑️ *Apagar um exame ou uma receita*\n` +
          `*[10]* 💊 *Remover um medicamento da minha lista*\n\n` +
          `👉 *Escolha uma opção (1 a 10)* ou me diga diretamente o que você quer alterar ou apagar (também pode mandar um áudio).\n` +
          `_Digite *SAIR* para voltar ao menu principal._`
        ), (
          `✏️ *Edit Profile Details*\n\n` +
          `Which detail do you want to change?\n\n` +
          `*[1]* 👥 *Emergency Contact*\n` +
          (contact ? `   _Current: ${contact.fullName} (${contact.phoneNumber})_\n` : '') +
          `*[2]* 📧 *Email*\n` +
          `*[3]* 📍 *Address / Home*\n` +
          `*[4]* ⚠️ *Severe Allergies*\n` +
          `*[5]* 🩺 *Medical Conditions*\n` +
          `*[6]* 👤 *Full Name or ID Card*\n` +
          `*[7]* 🩸 *Blood Type*\n` +
          `*[8]* ✍️ *Other change*\n` +
          `*[9]* 🗑️ *Delete a test result or a prescription*\n` +
          `*[10]* 💊 *Remove a medication from my list*\n\n` +
          `👉 *Choose an option (1 to 10)* or just tell me what you want to change or delete (you can also send a voice message).\n` +
          `_Type *EXIT* to go back to the main menu._`
        ));
      };

      // Helper: Procesador universal de actualización de perfil
      const handleProfileUpdate = async (input: string, silentFallback: boolean = false): Promise<BotResponse | null> => {
        const raw = (input || '').trim();
        if (!raw) {
          if (silentFallback) return null;
          await updateState('ACTIVE_EDIT_MENU', {});
          return { replyText: await getEditMenuText() };
        }

        // 1. Quitar medicación: "ya no tomo X", "dejé de tomar X", "sacar X"
        const stopMatch = raw.match(/^\s*(?:ya no (?:tomo|uso)|dej[eé] de (?:tomar|usar)|sacar|quitar|eliminar|borrar)\s+(.{2,})/i);
        const stopIsNotMed = !!stopMatch && /\b(contacto|estudios?|recetas?|documentos?|archivos?|alergias?|turnos?|citas?|recordatorios?|cuenta|datos|perfil|direccion|correo|email)\b/.test(norm(stopMatch[1]));
        if (stopMatch && !stopIsNotMed) {
          const { list, removed } = removeMedication(meds, stopMatch[1].trim());
          if (removed.length) {
            await persistMeds(list);
            await updateState('ACTIVE_MEMBER', {});
            return {
              replyText:
                T(`✅ Saqué de tu medicación: *${removed.join(', ')}*\n\n` +
                `_Escribí *MENU* para ver las opciones principales._`, `✅ Removi da sua medicação: *${removed.join(', ')}*\n\n` +
                `_Digite *MENU* para ver as opções principais._`, `✅ Removed from your medication: *${removed.join(', ')}*\n\n` +
                `_Type *MENU* to see the main options._`),
            };
          }
          if (!silentFallback) {
            return {
              replyText: T(`No encontré "*${stopMatch[1].trim()}*" en tu lista de medicación activa. Escribí *4* para ver tu perfil médico.`, `Não encontrei "*${stopMatch[1].trim()}*" na sua lista de medicação ativa. Digite *4* para ver seu perfil médico.`, `I couldn't find "*${stopMatch[1].trim()}*" in your active medication list. Type *4* to see your medical profile.`),
            };
          }
        }

        // 2. Interpretar comando mediante NlpHandler (heurística + Niro AI)
        const parsed = await NlpHandler.parseIntentAsync(raw);
        if (parsed.contactPhone) parsed.contactPhone = normContactPhone(parsed.contactPhone, user.phoneNumber) || parsed.contactPhone;

        // Contacto de emergencia
        if (parsed.intent === 'CHANGE_CONTACT') {
          if (parsed.isIntentOnly || (!parsed.contactName && !parsed.contactPhone)) {
            await updateState('ACTIVE_EDIT_CONTACT', {});
            const cur = await prisma.emergencyContact.findFirst({
              where: { userId: user.id },
              orderBy: { isPrimary: 'desc' },
            });
            return {
              replyText:
                T(`👥 *Modificar Contacto de Emergencia*\n\n` +
                (cur ? `Contacto actual: *${cur.fullName}* (${cur.phoneNumber})\n\n` : '') +
                `👉 Indicame el *Nombre* y *Teléfono* del nuevo contacto de emergencia (podés escribirlo o enviar un audio).\n` +
                `_Ejemplo: "María López 0981123456"_\n\n` +
                `_Escribí *SALIR* para cancelar._`, `👥 *Alterar Contato de Emergência*\n\n` +
                (cur ? `Contato atual: *${cur.fullName}* (${cur.phoneNumber})\n\n` : '') +
                `👉 Me informe o *Nome* e o *Telefone* do novo contato de emergência (você pode escrever ou enviar um áudio).\n` +
                `_Exemplo: "María López 0981123456"_\n\n` +
                `_Digite *SAIR* para cancelar._`, `👥 *Change Emergency Contact*\n\n` +
                (cur ? `Current contact: *${cur.fullName}* (${cur.phoneNumber})\n\n` : '') +
                `👉 Tell me the *Name* and *Phone* of the new emergency contact (you can type it or send a voice message).\n` +
                `_Example: "María López 0981123456"_\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }

          if (parsed.contactPhone && parsed.contactName) {
            await prisma.emergencyContact.deleteMany({ where: { userId: user.id } });
            await prisma.emergencyContact.create({
              data: {
                userId: user.id,
                fullName: parsed.contactName,
                phoneNumber: parsed.contactPhone,
                relationship: parsed.contactRelationship || 'Contacto',
                isPrimary: true,
              },
            });
            await updateState('ACTIVE_MEMBER', {});
            return {
              replyText:
                T(`✅ *Contacto de emergencia actualizado con éxito:*\n\n` +
                `👤 *Nombre:* ${parsed.contactName}\n` +
                `📞 *Teléfono:* ${parsed.contactPhone}\n` +
                (parsed.contactRelationship ? `🤝 *Relación:* ${parsed.contactRelationship}\n` : '') +
                `\n_Tu perfil público de rescate ya refleja este cambio._\n\n` +
                `_Escribí *MENU* para ver las opciones principales._`, `✅ *Contato de emergência atualizado com sucesso:*\n\n` +
                `👤 *Nome:* ${parsed.contactName}\n` +
                `📞 *Telefone:* ${parsed.contactPhone}\n` +
                (parsed.contactRelationship ? `🤝 *Relação:* ${parsed.contactRelationship}\n` : '') +
                `\n_Seu perfil público de resgate já reflete esta alteração._\n\n` +
                `_Digite *MENU* para ver as opções principais._`, `✅ *Emergency contact updated successfully:*\n\n` +
                `👤 *Name:* ${parsed.contactName}\n` +
                `📞 *Phone:* ${parsed.contactPhone}\n` +
                (parsed.contactRelationship ? `🤝 *Relationship:* ${parsed.contactRelationship}\n` : '') +
                `\n_Your public rescue profile already reflects this change._\n\n` +
                `_Type *MENU* to see the main options._`),
            };
          }

          if (parsed.contactName && !parsed.contactPhone) {
            await updateState('ACTIVE_EDIT_CONTACT', { editPendingName: parsed.contactName });
            return {
              replyText:
                T(`👤 *Contacto:* ${parsed.contactName}\n\n` +
                `📞 Por favor indicame su *número de teléfono* (ej: 0981123456) para guardarlo:\n\n` +
                `_Escribí *SALIR* para cancelar._`, `👤 *Contato:* ${parsed.contactName}\n\n` +
                `📞 Por favor, me informe o *número de telefone* dessa pessoa (ex: 0981123456) para salvar:\n\n` +
                `_Digite *SAIR* para cancelar._`, `👤 *Contact:* ${parsed.contactName}\n\n` +
                `📞 Please give me their *phone number* (e.g. 0981123456) so I can save it:\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }

          if (parsed.contactPhone && !parsed.contactName) {
            const cur = await prisma.emergencyContact.findFirst({
              where: { userId: user.id },
              orderBy: { isPrimary: 'desc' },
            });
            if (cur) {
              await prisma.emergencyContact.update({
                where: { id: cur.id },
                data: { phoneNumber: parsed.contactPhone },
              });
              await updateState('ACTIVE_MEMBER', {});
              return {
                replyText:
                  T(`✅ *Teléfono de emergencia actualizado con éxito:*\n\n` +
                  `👤 *Nombre:* ${cur.fullName}\n` +
                  `📞 *Teléfono:* ${parsed.contactPhone}\n\n` +
                  `_Tu perfil público de rescate ya refleja este cambio._\n\n` +
                  `_Escribí *MENU* para ver las opciones principales._`, `✅ *Telefone de emergência atualizado com sucesso:*\n\n` +
                  `👤 *Nome:* ${cur.fullName}\n` +
                  `📞 *Telefone:* ${parsed.contactPhone}\n\n` +
                  `_Seu perfil público de resgate já reflete esta alteração._\n\n` +
                  `_Digite *MENU* para ver as opções principais._`, `✅ *Emergency phone updated successfully:*\n\n` +
                  `👤 *Name:* ${cur.fullName}\n` +
                  `📞 *Phone:* ${parsed.contactPhone}\n\n` +
                  `_Your public rescue profile already reflects this change._\n\n` +
                  `_Type *MENU* to see the main options._`),
              };
            }
            await updateState('ACTIVE_EDIT_CONTACT', { editPendingPhone: parsed.contactPhone });
            return {
              replyText:
                T(`📞 *Teléfono:* ${parsed.contactPhone}\n\n` +
                `👉 Por favor decime el *Nombre y Apellido* de esta persona:\n\n` +
                `_Escribí *SALIR* para cancelar._`, `📞 *Telefone:* ${parsed.contactPhone}\n\n` +
                `👉 Por favor, me diga o *Nome e Sobrenome* desta pessoa:\n\n` +
                `_Digite *SAIR* para cancelar._`, `📞 *Phone:* ${parsed.contactPhone}\n\n` +
                `👉 Please tell me this person's *First and Last Name*:\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
        }

        // Correo electrónico
        if (parsed.intent === 'CHANGE_EMAIL') {
          if (parsed.isIntentOnly || !parsed.value) {
            await updateState('ACTIVE_EDIT_EMAIL', {});
            return {
              replyText:
                T(`📧 *Modificar Correo Electrónico*\n\n` +
                `Correo actual: *${user.email || 'Sin asignar'}*\n\n` +
                `👉 Escribí tu nueva dirección de correo electrónico (ej: tu-nombre@gmail.com).\n\n` +
                `_Escribí *SALIR* para cancelar._`, `📧 *Alterar E-mail*\n\n` +
                `E-mail atual: *${user.email || 'Não informado'}*\n\n` +
                `👉 Digite seu novo endereço de e-mail (ex: seu-nome@gmail.com).\n\n` +
                `_Digite *SAIR* para cancelar._`, `📧 *Change Email*\n\n` +
                `Current email: *${user.email || 'Not set'}*\n\n` +
                `👉 Type your new email address (e.g. your-name@gmail.com).\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
          await prisma.user.update({
            where: { id: user.id },
            data: { email: parsed.value },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Correo electrónico actualizado con éxito:*\n` +
              `📧 ${parsed.value}\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *E-mail atualizado com sucesso:*\n` +
              `📧 ${parsed.value}\n\n` +
              `_Digite *MENU* para ver as opções principais._`, `✅ *Email updated successfully:*\n` +
              `📧 ${parsed.value}\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        // Dirección / Domicilio
        if (parsed.intent === 'CHANGE_ADDRESS') {
          if (parsed.isIntentOnly || !parsed.value) {
            await updateState('ACTIVE_EDIT_ADDRESS', {});
            return {
              replyText:
                T(`📍 *Modificar Dirección / Domicilio*\n\n` +
                `Dirección actual: *${user.address || 'Sin asignar'}*\n\n` +
                `👉 Escribí tu nueva dirección o domicilio (ej: Avda. España 1234 c/ Brasil, Asunción).\n\n` +
                `_Escribí *SALIR* para cancelar._`, `📍 *Alterar Endereço / Domicílio*\n\n` +
                `Endereço atual: *${user.address || 'Não informado'}*\n\n` +
                `👉 Digite seu novo endereço (ex: Avda. España 1234 c/ Brasil, Asunción).\n\n` +
                `_Digite *SAIR* para cancelar._`, `📍 *Change Address*\n\n` +
                `Current address: *${user.address || 'Not set'}*\n\n` +
                `👉 Type your new address (e.g. Avda. España 1234 c/ Brasil, Asunción).\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
          await prisma.user.update({
            where: { id: user.id },
            data: { address: parsed.value },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Dirección actualizada con éxito:*\n` +
              `📍 ${parsed.value}\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *Endereço atualizado com sucesso:*\n` +
              `📍 ${parsed.value}\n\n` +
              `_Digite *MENU* para ver as opções principais._`, `✅ *Address updated successfully:*\n` +
              `📍 ${parsed.value}\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        // Alergias severas
        if (parsed.intent === 'CHANGE_ALLERGY') {
          if (parsed.isIntentOnly || !parsed.value) {
            await updateState('ACTIVE_EDIT_ALLERGY', {});
            return {
              replyText:
                T(`⚠️ *Modificar Alergias Severas*\n\n` +
                `Alergias actuales: *${user.severeAllergies || 'Ninguna declarada'}*\n\n` +
                `👉 Escribí a qué medicamentos o sustancias tenés alergia (o "Ninguna").\n\n` +
                `_Escribí *SALIR* para cancelar._`, `⚠️ *Alterar Alergias Graves*\n\n` +
                `Alergias atuais: *${user.severeAllergies || 'Nenhuma declarada'}*\n\n` +
                `👉 Digite a quais medicamentos ou substâncias você tem alergia (ou "Nenhuma").\n\n` +
                `_Digite *SAIR* para cancelar._`, `⚠️ *Change Severe Allergies*\n\n` +
                `Current allergies: *${user.severeAllergies || 'None declared'}*\n\n` +
                `👉 Type which medications or substances you're allergic to (or "None").\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
          await prisma.user.update({
            where: { id: user.id },
            data: { severeAllergies: parsed.value },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Alergias actualizadas en tiempo real:*\n` +
              `⚠️ ${parsed.value}\n\n` +
              `Tu perfil público de rescate ya refleja este cambio.\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *Alergias atualizadas em tempo real:*\n` +
              `⚠️ ${parsed.value}\n\n` +
              `Seu perfil público de resgate já reflete esta alteração.\n\n` +
              `_Digite *MENU* para ver as opções principais._`, `✅ *Allergies updated in real time:*\n` +
              `⚠️ ${parsed.value}\n\n` +
              `Your public rescue profile already reflects this change.\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        // Grupo sanguíneo
        if (parsed.intent === 'CHANGE_BLOOD_TYPE') {
          if (parsed.isIntentOnly || !parsed.value) {
            await updateState('ACTIVE_EDIT_BLOOD', {});
            return {
              replyText:
                T(`🩸 *Modificar Grupo Sanguíneo*\n\n` +
                `Grupo actual: *${user.bloodType || 'Sin registrar'}*\n\n` +
                `👉 Escribí tu grupo sanguíneo (ej: *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
                `_Escribí *SALIR* para cancelar._`, `🩸 *Alterar Tipo Sanguíneo*\n\n` +
                `Tipo atual: *${user.bloodType || 'Não registrado'}*\n\n` +
                `👉 Digite seu tipo sanguíneo (ex: *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
                `_Digite *SAIR* para cancelar._`, `🩸 *Change Blood Type*\n\n` +
                `Current blood type: *${user.bloodType || 'Not recorded'}*\n\n` +
                `👉 Type your blood type (e.g. *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
          await prisma.user.update({
            where: { id: user.id },
            data: { bloodType: parsed.value },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Grupo sanguíneo actualizado con éxito:*\n` +
              `🩸 ${parsed.value}\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *Tipo sanguíneo atualizado com sucesso:*\n` +
              `🩸 ${parsed.value}\n\n` +
              `_Digite *MENU* para ver as opções principais._`, `✅ *Blood type updated successfully:*\n` +
              `🩸 ${parsed.value}\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        // Nombre
        if (parsed.intent === 'CHANGE_NAME') {
          if (parsed.isIntentOnly || !parsed.value) {
            await updateState('ACTIVE_EDIT_IDENTITY', {});
            return {
              replyText:
                T(`👤 *Modificar Nombre Completo*\n\n` +
                `Nombre actual: *${user.fullName || 'Sin registrar'}*\n\n` +
                `👉 Escribí tu nombre completo correcto.\n\n` +
                `_Escribí *SALIR* para cancelar._`, `👤 *Alterar Nome Completo*\n\n` +
                `Nome atual: *${user.fullName || 'Não registrado'}*\n\n` +
                `👉 Digite seu nome completo correto.\n\n` +
                `_Digite *SAIR* para cancelar._`, `👤 *Change Full Name*\n\n` +
                `Current name: *${user.fullName || 'Not recorded'}*\n\n` +
                `👉 Type your correct full name.\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
          const cleanName = parsed.value.replace(/\s+/g, ' ').trim().slice(0, 120);
          await prisma.user.update({
            where: { id: user.id },
            data: { fullName: cleanName },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Nombre corregido con éxito:*\n` +
              `👤 ${cleanName}\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *Nome corrigido com sucesso:*\n` +
              `👤 ${cleanName}\n\n` +
              `_Digite *MENU* para ver as opções principais._`, `✅ *Name corrected successfully:*\n` +
              `👤 ${cleanName}\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        // Cédula de identidad
        if (parsed.intent === 'CHANGE_CI') {
          if (parsed.isIntentOnly || !parsed.value) {
            await updateState('ACTIVE_EDIT_IDENTITY', {});
            return {
              replyText:
                T(`👤 *Modificar Cédula de Identidad*\n\n` +
                `Cédula actual: *${user.ciNumber || 'Sin registrar'}*\n\n` +
                `👉 Escribí tu número de cédula (sólo dígitos).\n\n` +
                `_Escribí *SALIR* para cancelar._`, `👤 *Alterar Documento de Identidade*\n\n` +
                `Documento atual: *${user.ciNumber || 'Não registrado'}*\n\n` +
                `👉 Digite o número do seu documento (só dígitos).\n\n` +
                `_Digite *SAIR* para cancelar._`, `👤 *Change ID Card*\n\n` +
                `Current ID card: *${user.ciNumber || 'Not recorded'}*\n\n` +
                `👉 Type your ID card number (digits only).\n\n` +
                `_Type *EXIT* to cancel._`),
            };
          }
          await prisma.user.update({
            where: { id: user.id },
            data: { ciNumber: parsed.value },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Cédula de identidad corregida con éxito:*\n` +
              `🪪 ${parsed.value}\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *Documento de identidade corrigido com sucesso:*\n` +
              `🪪 ${parsed.value}\n\n` +
              `_Digite *MENU* para ver as opções principais._`, `✅ *ID card corrected successfully:*\n` +
              `🪪 ${parsed.value}\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        // Condiciones médicas
        if (parsed.intent === 'CHANGE_CONDITIONS' && parsed.value) {
          const label = await matchConditionLabel(parsed.value);
          if (label) {
            const remove = isRemoveConditionCmd(parsed.value);
            const next = await applyConditionChange(user.id, user.emergencyConditions, label, remove);
            await updateState('ACTIVE_MEMBER', {});
            return {
              replyText:
                T(`✅ *Condiciones médicas actualizadas${remove ? ` — se sacó "${label}"` : ` — se agregó "${label}"`}:*\n\n` +
                (next.length ? next.map((c) => `• ${c}`).join('\n') : '_Ninguna declarada_') +
                `\n\n_Escribí *MENU* para ver las opciones principales._`, `✅ *Condições médicas atualizadas${remove ? ` — removido "${label}"` : ` — adicionado "${label}"`}:*\n\n` +
                (next.length ? next.map((c) => `• ${c}`).join('\n') : '_Nenhuma declarada_') +
                `\n\n_Digite *MENU* para ver as opções principais._`, `✅ *Medical conditions updated${remove ? ` — removed "${label}"` : ` — added "${label}"`}:*\n\n` +
                (next.length ? next.map((c) => `• ${c}`).join('\n') : '_None declared_') +
                `\n\n_Type *MENU* to see the main options._`),
            };
          }
        }

        if (silentFallback) return null;

        await updateState('ACTIVE_EDIT_MENU', {});
        return {
          replyText:
            T(`🤔 No pude identificar qué dato específico deseás modificar.\n\n` +
            (await getEditMenuText()), `🤔 Não consegui identificar qual dado específico você deseja alterar.\n\n` +
            (await getEditMenuText()), `🤔 I couldn't tell which specific detail you want to change.\n\n` +
            (await getEditMenuText())),
        };
      };

      // Sub-modo: Menú de selección de qué dato modificar
      // Sub-modo: borrar estudios / recetas (elige de la lista → confirma → se borra)
      if (subMode === 'ACTIVE_EDIT_DELDOC') {
        const tmp = getTempData();
        const ids: string[] = Array.isArray(tmp.delDocs) ? tmp.delDocs : [];
        const pick: string[] | null = Array.isArray(tmp.delPick) && tmp.delPick.length ? tmp.delPick : null;
        if (pick) {
          if (/^(1|s[ií]|sip?|dale|ok|okey|confirmo|confirmar|borrar|borralo|borralos|eliminar|yes)$/.test(norm(cleanText))) {
            const rows = await prisma.medicalStudy.findMany({ where: { userId: user.id, id: { in: pick } } });
            await prisma.medicalStudy.deleteMany({ where: { userId: user.id, id: { in: pick } } });
            for (const r of rows) {
              const name = (r.fileUrl || '').split('?')[0].split('/').pop();
              if (name) await StorageService.deleteFile(path.join(config.storage.uploadDir, 'medical_studies', name));
            }
            await updateState('ACTIVE_MEMBER', { delDocs: null, delPick: null });
            const left = await prisma.medicalStudy.count({ where: { userId: user.id } });
            return {
              replyText: tr(
                `🗑️ *Listo, borré ${rows.length === 1 ? `"${rows[0].title}"` : `${rows.length} documentos`}.*\nTe quedan ${left} guardado(s).\n\n_Escribí *MENU* para ver las opciones._`,
                `🗑️ *Oĩma.* Opyta ${left}.\n\n_Ehai *MENU*._`, `🗑️ *Pronto, apaguei ${rows.length === 1 ? `"${rows[0].title}"` : `${rows.length} documentos`}.*\nRestam ${left} salvo(s).\n\n_Escreva *MENU* para ver as opções._`, `🗑️ *Done, I deleted ${rows.length === 1 ? `"${rows[0].title}"` : `${rows.length} documents`}.*\nYou have ${left} saved left.\n\n_Type *MENU* to see the options._`
              ),
            };
          }
          await updateState('ACTIVE_MEMBER', { delDocs: null, delPick: null });
          return { replyText: tr('👍 No borré nada.\n\n_Escribí *MENU* para ver las opciones._', "👍 Nda'ipe'ái mba'eve.", '👍 Não apaguei nada.\n\n_Escreva *MENU* para ver as opções._', '👍 I didn\'t delete anything.\n\n_Type *MENU* to see the options._') };
        }
        const idx = pickNumbers(cleanText, ids.length);
        if (!idx.length) {
          return {
            replyText: tr(
              `No entendí cuál. Respondé con el *número* de la lista (o varios: _1, 3, 5_), *TODOS*, o *SALIR* para cancelar.`,
              `Embohovái papapy reheve térã *SALIR*.`, `Não entendi qual. Responda com o *número* da lista (ou vários: _1, 3, 5_), *TODOS*, ou *SAIR* para cancelar.`, `I didn't get which one. Reply with the *number* from the list (or several: _1, 3, 5_), *ALL*, or *EXIT* to cancel.`
            ),
          };
        }
        const chosen = idx.map((i) => ids[i]);
        const rows = await prisma.medicalStudy.findMany({ where: { userId: user.id, id: { in: chosen } }, orderBy: { createdAt: 'asc' } });
        if (!rows.length) return startDeleteDocs();
        await updateState('ACTIVE_EDIT_DELDOC', { delPick: rows.map((r) => r.id) });
        return {
          replyText:
            T(tr(`⚠️ *¿Borro definitivamente ${rows.length === 1 ? 'este documento' : `estos ${rows.length} documentos`}?*\n\n`, `⚠️ *Aipe'ápa?*\n\n`, `⚠️ *Apago definitivamente ${rows.length === 1 ? 'este documento' : `estes ${rows.length} documentos`}?*\n\n`, `⚠️ *Permanently delete ${rows.length === 1 ? 'this document' : `these ${rows.length} documents`}?*\n\n`) +
            rows.slice(0, 30).map((r) => `• ${r.studyType === 'PRESCRIPTION' ? '📄' : '🧪'} ${r.title}`).join('\n') +
            (rows.length > 30 ? `\n… y ${rows.length - 30} más` : '') +
            tr(`\n\n_No se puede deshacer._\n*[1]* Sí, borrar   *[2]* No`, `\n\n*[1]* Heẽ   *[2]* Nahániri`, `\n\n_Não é possível desfazer._\n*[1]* Sim, apagar   *[2]* Não`, `\n\n_This can't be undone._\n*[1]* Yes, delete   *[2]* No`), tr(`⚠️ *¿Borro definitivamente ${rows.length === 1 ? 'este documento' : `estos ${rows.length} documentos`}?*\n\n`, `⚠️ *Aipe'ápa?*\n\n`, `⚠️ *Apago definitivamente ${rows.length === 1 ? 'este documento' : `estes ${rows.length} documentos`}?*\n\n`, `⚠️ *Permanently delete ${rows.length === 1 ? 'this document' : `these ${rows.length} documents`}?*\n\n`) +
            rows.slice(0, 30).map((r) => `• ${r.studyType === 'PRESCRIPTION' ? '📄' : '🧪'} ${r.title}`).join('\n') +
            (rows.length > 30 ? `\n… e mais ${rows.length - 30}` : '') +
            tr(`\n\n_No se puede deshacer._\n*[1]* Sí, borrar   *[2]* No`, `\n\n*[1]* Heẽ   *[2]* Nahániri`, `\n\n_Não é possível desfazer._\n*[1]* Sim, apagar   *[2]* Não`, `\n\n_This can't be undone._\n*[1]* Yes, delete   *[2]* No`), tr(`⚠️ *¿Borro definitivamente ${rows.length === 1 ? 'este documento' : `estos ${rows.length} documentos`}?*\n\n`, `⚠️ *Aipe'ápa?*\n\n`, `⚠️ *Apago definitivamente ${rows.length === 1 ? 'este documento' : `estes ${rows.length} documentos`}?*\n\n`, `⚠️ *Permanently delete ${rows.length === 1 ? 'this document' : `these ${rows.length} documents`}?*\n\n`) +
            rows.slice(0, 30).map((r) => `• ${r.studyType === 'PRESCRIPTION' ? '📄' : '🧪'} ${r.title}`).join('\n') +
            (rows.length > 30 ? `\n… and ${rows.length - 30} more` : '') +
            tr(`\n\n_No se puede deshacer._\n*[1]* Sí, borrar   *[2]* No`, `\n\n*[1]* Heẽ   *[2]* Nahániri`, `\n\n_Não é possível desfazer._\n*[1]* Sim, apagar   *[2]* Não`, `\n\n_This can't be undone._\n*[1]* Yes, delete   *[2]* No`)),
        };
      }

      // Sub-modo: quitar medicamentos de la lista
      if (subMode === 'ACTIVE_EDIT_DELMED') {
        const idx = pickNumbers(cleanText, meds.length);
        let list = meds;
        const removed: string[] = [];
        if (idx.length) {
          removed.push(...idx.map((i) => meds[i].name));
          list = meds.filter((_, i) => !idx.includes(i));
        } else if (cleanText) {
          const r = removeMedication(meds, cleanText.replace(/^\s*(?:ya no (?:tomo|uso)|dej[eé] de (?:tomar|usar)|sacar|quitar|eliminar|borrar)\s+/i, '').trim());
          list = r.list;
          removed.push(...r.removed);
        }
        if (!removed.length) {
          return { replyText: tr(`No encontré ese medicamento. Respondé con el *número* de la lista, o *SALIR* para cancelar.`, `Ndajuhúi. Embohovái papapy reheve térã *SALIR*.`, `Não encontrei esse medicamento. Responda com o *número* da lista, ou *SAIR* para cancelar.`, `I couldn't find that medication. Reply with the *number* from the list, or *EXIT* to cancel.`) };
        }
        await persistMeds(list);
        await updateState('ACTIVE_MEMBER', {});
        return {
          replyText: tr(
            `✅ Saqué de tu medicación: *${removed.join(', ')}*\n` +
              `_Si tenía un recordatorio de horario, lo podés borrar en la opción *5*._\n\n_Escribí *MENU* para ver las opciones._`,
            `✅ Aipe'a: *${removed.join(', ')}*\n\n_Ehai *MENU*._`, `✅ Tirei da sua medicação: *${removed.join(', ')}*\n` +
              `_Se havia um lembrete de horário, você pode apagá-lo na opção *5*._\n\n_Escreva *MENU* para ver as opções._`, `✅ Removed from your medication: *${removed.join(', ')}*\n` +
              `_If it had a scheduled reminder, you can delete it in option *5*._\n\n_Type *MENU* to see the options._`
          ),
        };
      }

      if (subMode === 'ACTIVE_EDIT_MENU') {
        if (cleanText === '9') return startDeleteDocs();
        if (cleanText === '10') return startDeleteMeds();
        if (cleanText === '1' || /\b(contacto|familiar|tel[eé]fono|avisar)\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_CONTACT', {});
          const contact = await prisma.emergencyContact.findFirst({
            where: { userId: user.id },
            orderBy: { isPrimary: 'desc' },
          });
          return {
            replyText:
              T(`👥 *Modificar Contacto de Emergencia*\n\n` +
              `Contacto actual:\n` +
              (contact ? `👤 ${contact.fullName}\n📞 ${contact.phoneNumber}` : `_Sin contacto asignado_`) +
              `\n\n👉 Escribí o mandá un audio con el *Nombre* y *Teléfono* del nuevo contacto.\n` +
              `_Ejemplo: "María López 0981123456"_\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `👥 *Alterar Contato de Emergência*\n\n` +
              `Contato atual:\n` +
              (contact ? `👤 ${contact.fullName}\n📞 ${contact.phoneNumber}` : `_Sem contato cadastrado_`) +
              `\n\n👉 Escreva ou mande um áudio com o *Nome* e o *Telefone* do novo contato.\n` +
              `_Exemplo: "María López 0981123456"_\n\n` +
              `_Digite *SAIR* para voltar ao menu._`, `👥 *Change Emergency Contact*\n\n` +
              `Current contact:\n` +
              (contact ? `👤 ${contact.fullName}\n📞 ${contact.phoneNumber}` : `_No contact assigned_`) +
              `\n\n👉 Type or send a voice message with the *Name* and *Phone* of the new contact.\n` +
              `_Example: "María López 0981123456"_\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '2' || /\b(correo|email|mail)\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_EMAIL', {});
          return {
            replyText:
              T(`📧 *Modificar Correo Electrónico*\n\n` +
              `Correo actual: *${user.email || 'Sin asignar'}*\n\n` +
              `👉 Escribí tu nueva dirección de correo (ej: tu-nombre@gmail.com).\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `📧 *Alterar E-mail*\n\n` +
              `E-mail atual: *${user.email || 'Não informado'}*\n\n` +
              `👉 Escreva seu novo endereço de e-mail (ex: seu-nome@gmail.com).\n\n` +
              `_Escreva *SAIR* para voltar ao menu._`, `📧 *Change Email*\n\n` +
              `Current email: *${user.email || 'Not set'}*\n\n` +
              `👉 Type your new email address (e.g. your-name@gmail.com).\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '3' || /\b(direcci[oó]n|domicilio|casa|vivo)\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_ADDRESS', {});
          return {
            replyText:
              T(`📍 *Modificar Dirección / Domicilio*\n\n` +
              `Dirección actual: *${user.address || 'Sin asignar'}*\n\n` +
              `👉 Escribí tu nueva dirección o domicilio (ej: Avda. España 1234 c/ Brasil, Asunción).\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `📍 *Alterar Endereço / Domicílio*\n\n` +
              `Endereço atual: *${user.address || 'Não informado'}*\n\n` +
              `👉 Escreva seu novo endereço ou domicílio (ex: Avda. España 1234 c/ Brasil, Asunción).\n\n` +
              `_Escreva *SAIR* para voltar ao menu._`, `📍 *Change Address / Home*\n\n` +
              `Current address: *${user.address || 'Not set'}*\n\n` +
              `👉 Type your new address or home address (e.g. Avda. España 1234 c/ Brasil, Asunción).\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '4' || /\b(alergia|al[eé]rgic[oa])\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_ALLERGY', {});
          return {
            replyText:
              T(`⚠️ *Modificar Alergias Severas*\n\n` +
              `Alergias actuales: *${user.severeAllergies || 'Ninguna declarada'}*\n\n` +
              `👉 Escribí a qué sustancias o medicamentos tenés alergia (ej: Penicilina, Ibuprofeno, Maní).\n` +
              `_Si no tenés ninguna, escribí "Ninguna"._\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `⚠️ *Alterar Alergias Graves*\n\n` +
              `Alergias atuais: *${user.severeAllergies || 'Nenhuma declarada'}*\n\n` +
              `👉 Escreva a quais substâncias ou medicamentos você tem alergia (ex: Penicilina, Ibuprofeno, Amendoim).\n` +
              `_Se não tiver nenhuma, escreva "Nenhuma"._\n\n` +
              `_Escreva *SAIR* para voltar ao menu._`, `⚠️ *Change Severe Allergies*\n\n` +
              `Current allergies: *${user.severeAllergies || 'None declared'}*\n\n` +
              `👉 Type which substances or medications you are allergic to (e.g. Penicilina, Ibuprofeno, Peanuts).\n` +
              `_If you have none, type "None"._\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '5' || /\b(condici[oó]n|enfermedad|patolog[ií]a)\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_CONDITIONS', {});
          let condStr = '_Ninguna declarada_';
          try {
            const arr = user.emergencyConditions ? JSON.parse(user.emergencyConditions) : [];
            if (Array.isArray(arr) && arr.length) condStr = arr.map((c: string) => `• ${c}`).join('\n');
          } catch {
            if (user.emergencyConditions) condStr = `• ${user.emergencyConditions}`;
          }
          return {
            replyText:
              T(`🩺 *Condiciones Médicas / Preexistencias*\n\n` +
              `Condiciones actuales:\n${condStr}\n\n` +
              `👉 Escribí lo que querés agregar o quitar.\n` +
              `_Ejemplos: "Tengo Hipertensión", "Agregar Diabetes", "Ya no tengo Asma"_\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `🩺 *Condições Médicas / Doenças Preexistentes*\n\n` +
              `Condições atuais:\n${condStr}\n\n` +
              `👉 Escreva o que você quer adicionar ou remover.\n` +
              `_Exemplos: "Tenho Hipertensão", "Adicionar Diabetes", "Não tenho mais Asma"_\n\n` +
              `_Escreva *SAIR* para voltar ao menu._`, `🩺 *Medical Conditions / Pre-existing Conditions*\n\n` +
              `Current conditions:\n${condStr}\n\n` +
              `👉 Type what you want to add or remove.\n` +
              `_Examples: "I have Hypertension", "Add Diabetes", "I no longer have Asthma"_\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '6' || /\b(nombre|c[eé]dula|identidad|apellido)\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_IDENTITY', {});
          return {
            replyText:
              T(`👤 *Modificar Nombre o Cédula*\n\n` +
              `Datos actuales:\n` +
              `• Nombre: *${user.fullName || 'Sin registrar'}*\n` +
              `• Cédula: *${user.ciNumber || 'Sin registrar'}*\n\n` +
              `👉 Escribí tu nombre completo correcto o tu número de cédula.\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `👤 *Alterar Nome ou Documento*\n\n` +
              `Dados atuais:\n` +
              `• Nome: *${user.fullName || 'Não registrado'}*\n` +
              `• Documento: *${user.ciNumber || 'Não registrado'}*\n\n` +
              `👉 Escreva seu nome completo correto ou o número do seu documento.\n\n` +
              `_Escreva *SAIR* para voltar ao menu._`, `👤 *Change Name or ID Card*\n\n` +
              `Current details:\n` +
              `• Name: *${user.fullName || 'Not registered'}*\n` +
              `• ID card: *${user.ciNumber || 'Not registered'}*\n\n` +
              `👉 Type your correct full name or your ID card number.\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '7' || /\b(sangre|grupo\s+sangu|tipo\s+de\s+sangre)\b/i.test(lc)) {
          await updateState('ACTIVE_EDIT_BLOOD', {});
          return {
            replyText:
              T(`🩸 *Modificar Grupo Sanguíneo*\n\n` +
              `Grupo actual: *${user.bloodType || 'Sin registrar'}*\n\n` +
              `👉 Escribí tu grupo sanguíneo (ej: *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
              `_Escribí *SALIR* para volver al menú._`, `🩸 *Alterar Tipo Sanguíneo*\n\n` +
              `Tipo atual: *${user.bloodType || 'Não registrado'}*\n\n` +
              `👉 Escreva seu tipo sanguíneo (ex: *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
              `_Escreva *SAIR* para voltar ao menu._`, `🩸 *Change Blood Type*\n\n` +
              `Current blood type: *${user.bloodType || 'Not registered'}*\n\n` +
              `👉 Type your blood type (e.g. *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
              `_Type *EXIT* to go back to the menu._`),
          };
        }
        if (cleanText === '8' || /\botro|libre|escribir\b/i.test(lc)) {
          await updateState('ACTIVE_FREE_UPDATE', {});
          return {
            replyText:
              T(`✍️ *Modificación de Perfil*\n\n` +
              `Escribí o mandá un audio con lo que querés actualizar.\n` +
              `_Ejemplo: "Nuevo contacto Sofía 0983111222" o "Cambiar dirección a Barrio Jara"_\n\n` +
              `_Escribí *SALIR* para cancelar._`, `✍️ *Alteração de Perfil*\n\n` +
              `Escreva ou mande um áudio com o que você quer atualizar.\n` +
              `_Exemplo: "Novo contato Sofía 0983111222" ou "Mudar endereço para Barrio Jara"_\n\n` +
              `_Escreva *SAIR* para cancelar._`, `✍️ *Profile Update*\n\n` +
              `Type or send a voice note with what you want to update.\n` +
              `_Example: "New contact Sofía 0983111222" or "Change address to Barrio Jara"_\n\n` +
              `_Type *EXIT* to cancel._`),
          };
        }

        // Si escribió directamente el cambio (ej: "mi mama Maria 0981123456" o audio)
        const updateRes = await handleProfileUpdate(cleanText);
        if (updateRes) return updateRes;
      }

      // Sub-modo: Modificar Contacto de Emergencia
      if (subMode === 'ACTIVE_EDIT_CONTACT') {
        const tempData = getTempData();
        const pendingName = tempData?.editPendingName;
        const pendingPhone = tempData?.editPendingPhone;

        const parsed = await NlpHandler.parseIntentAsync(cleanText);
        let name = parsed.contactName;
        let phone = parsed.contactPhone;
        let relationship = parsed.contactRelationship;

        // Fallback directo en ACTIVE_EDIT_CONTACT si el usuario envió número y/o nombre
        const phoneMatch = cleanText.match(/(\+?\d[\d\s.-]{6,14}\d)/);
        if (!phone && phoneMatch) {
          phone = phoneMatch[1].replace(/[^\d+]/g, '');
        }
        if (phone) phone = normContactPhone(phone, user.phoneNumber) || phone;

        if (!relationship) {
          const relMatch = cleanText.match(
            /\b(madre|mam[aá]|padre|pap[aá]|espos[ao]|herman[ao]|hij[ao]|t[ií][ao]|prim[ao]|pareja|novi[ao]|amig[ao]|vecin[ao]|familiar)\b/i
          );
          if (relMatch) {
            relationship = relMatch[1].charAt(0).toUpperCase() + relMatch[1].slice(1).toLowerCase();
          }
        }

        if (!name && phoneMatch) {
          const textWithoutPhone = cleanText.replace(phoneMatch[0], '');
          const cleaned = textWithoutPhone
            .replace(/\b(es|mi|su|el|la|se\s+llama|llamado|llamada|nombre|contacto|de|para|emergencia|tel[eé]fono|celular|n[uú]mero|madre|mam[aá]|padre|pap[aá]|espos[ao]|herman[ao]|hij[ao]|t[ií][ao]|prim[ao]|pareja|novi[ao]|amig[ao]|vecin[ao]|familiar)\b/gi, ' ')
            .replace(/[^\p{L}\s]/gu, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (cleaned.length >= 2) {
            name = cleaned;
          }
        }

        if (phone && (name || pendingName)) {
          const finalName = (name || pendingName).trim();
          await prisma.emergencyContact.deleteMany({ where: { userId: user.id } });
          await prisma.emergencyContact.create({
            data: {
              userId: user.id,
              fullName: finalName,
              phoneNumber: phone,
              relationship: relationship || 'Contacto',
              isPrimary: true,
            },
          });
          await updateState('ACTIVE_MEMBER', { editPendingName: null, editPendingPhone: null });
          return {
            replyText:
              T(`✅ *Contacto de emergencia guardado con éxito:*\n\n` +
              `👤 *Nombre:* ${finalName}\n` +
              `📞 *Teléfono:* ${phone}\n` +
              (relationship ? `🤝 *Relación:* ${relationship}\n` : '') +
              `\n_Tu perfil público de rescate ya refleja este cambio._\n\n` +
              `_Escribí *MENU* para ver las opciones principales._`, `✅ *Contato de emergência salvo com sucesso:*\n\n` +
              `👤 *Nome:* ${finalName}\n` +
              `📞 *Telefone:* ${phone}\n` +
              (relationship ? `🤝 *Relação:* ${relationship}\n` : '') +
              `\n_Seu perfil público de resgate já mostra essa alteração._\n\n` +
              `_Escreva *MENU* para ver as opções principais._`, `✅ *Emergency contact saved successfully:*\n\n` +
              `👤 *Name:* ${finalName}\n` +
              `📞 *Phone:* ${phone}\n` +
              (relationship ? `🤝 *Relationship:* ${relationship}\n` : '') +
              `\n_Your public rescue profile already reflects this change._\n\n` +
              `_Type *MENU* to see the main options._`),
          };
        }

        if (phone && !name && !pendingName) {
          const existing = await prisma.emergencyContact.findFirst({
            where: { userId: user.id },
            orderBy: { isPrimary: 'desc' },
          });
          if (existing) {
            await prisma.emergencyContact.update({
              where: { id: existing.id },
              data: { phoneNumber: phone },
            });
            await updateState('ACTIVE_MEMBER', {});
            return {
              replyText:
                T(`✅ *Teléfono de emergencia actualizado con éxito:*\n\n` +
                `👤 *Nombre:* ${existing.fullName}\n` +
                `📞 *Teléfono:* ${phone}\n\n` +
                `_Tu perfil público de rescate ya refleja este cambio._\n\n` +
                `_Escribí *MENU* para ver las opciones principales._`, `✅ *Telefone de emergência atualizado com sucesso:*\n\n` +
                `👤 *Nome:* ${existing.fullName}\n` +
                `📞 *Telefone:* ${phone}\n\n` +
                `_Seu perfil público de resgate já mostra essa alteração._\n\n` +
                `_Escreva *MENU* para ver as opções principais._`, `✅ *Emergency phone updated successfully:*\n\n` +
                `👤 *Name:* ${existing.fullName}\n` +
                `📞 *Phone:* ${phone}\n\n` +
                `_Your public rescue profile already reflects this change._\n\n` +
                `_Type *MENU* to see the main options._`),
            };
          }
          await updateState('ACTIVE_EDIT_CONTACT', { editPendingPhone: phone });
          return {
            replyText:
              T(`📞 *Teléfono registrado:* ${phone}\n\n` +
              `👉 Ahora decime el *Nombre y Apellido* de esta persona:\n\n` +
              `_O escribí *SALIR* para cancelar._`, `📞 *Telefone registrado:* ${phone}\n\n` +
              `👉 Agora me diga o *Nome e Sobrenome* dessa pessoa:\n\n` +
              `_Ou escreva *SAIR* para cancelar._`, `📞 *Phone saved:* ${phone}\n\n` +
              `👉 Now tell me this person's *First and Last Name*:\n\n` +
              `_Or type *EXIT* to cancel._`),
          };
        }

        const cleanedName = cleanText
          .replace(/^(el|la|mi|nombre|contacto|se llama|es)\s+/i, '')
          .replace(/[.!]+$/, '')
          .trim();

        if (cleanedName.length >= 3 && !/\d/.test(cleanedName)) {
          if (pendingPhone) {
            await prisma.emergencyContact.deleteMany({ where: { userId: user.id } });
            await prisma.emergencyContact.create({
              data: {
                userId: user.id,
                fullName: cleanedName,
                phoneNumber: pendingPhone,
                relationship: 'Contacto',
                isPrimary: true,
              },
            });
            await updateState('ACTIVE_MEMBER', { editPendingName: null, editPendingPhone: null });
            return {
              replyText:
                T(`✅ *Contacto de emergencia guardado con éxito:*\n\n` +
                `👤 *Nombre:* ${cleanedName}\n` +
                `📞 *Teléfono:* ${pendingPhone}\n\n` +
                `_Tu perfil público de rescate ya refleja este cambio._\n\n` +
                `_Escribí *MENU* para ver las opciones principales._`, `✅ *Contato de emergência salvo com sucesso:*\n\n` +
                `👤 *Nome:* ${cleanedName}\n` +
                `📞 *Telefone:* ${pendingPhone}\n\n` +
                `_Seu perfil público de resgate já mostra essa alteração._\n\n` +
                `_Escreva *MENU* para ver as opções principais._`, `✅ *Emergency contact saved successfully:*\n\n` +
                `👤 *Name:* ${cleanedName}\n` +
                `📞 *Phone:* ${pendingPhone}\n\n` +
                `_Your public rescue profile already reflects this change._\n\n` +
                `_Type *MENU* to see the main options._`),
            };
          }

          await updateState('ACTIVE_EDIT_CONTACT', { editPendingName: cleanedName });
          return {
            replyText:
              T(`👤 *Nombre registrado:* ${cleanedName}\n\n` +
              `👉 Ahora escribí su *número de teléfono* (con código de área o celular, ej: 0981123456):\n\n` +
              `_O escribí *SALIR* para cancelar._`, `👤 *Nome registrado:* ${cleanedName}\n\n` +
              `👉 Agora escreva o *número de telefone* dessa pessoa (com código de área ou celular, ex: 0981123456):\n\n` +
              `_Ou escreva *SAIR* para cancelar._`, `👤 *Name saved:* ${cleanedName}\n\n` +
              `👉 Now type their *phone number* (with area code or mobile, e.g. 0981123456):\n\n` +
              `_Or type *EXIT* to cancel._`),
          };
        }

        return {
          replyText:
            T(`Por favor, indicame el *Nombre y Teléfono* del contacto de emergencia.\n` +
            `_Ejemplo: "María López 0981123456"_\n\n` +
            `_Escribí *SALIR* para cancelar._`, `Por favor, me informe o *Nome e Telefone* do contato de emergência.\n` +
            `_Exemplo: "María López 0981123456"_\n\n` +
            `_Escreva *SAIR* para cancelar._`, `Please tell me the emergency contact's *Name and Phone*.\n` +
            `_Example: "María López 0981123456"_\n\n` +
            `_Type *EXIT* to cancel._`),
        };
      }

      // Sub-modo: Modificar Correo
      if (subMode === 'ACTIVE_EDIT_EMAIL') {
        const emailMatch = cleanText.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
        if (emailMatch) {
          const newEmail = emailMatch[1].toLowerCase().trim();
          await prisma.user.update({
            where: { id: user.id },
            data: { email: newEmail },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Correo electrónico actualizado con éxito:*\n` +
              `📧 ${newEmail}\n\n` +
              `_Escribí *MENU* para volver al menú principal._`, `✅ *E-mail atualizado com sucesso:*\n` +
              `📧 ${newEmail}\n\n` +
              `_Escreva *MENU* para voltar ao menu principal._`, `✅ *Email updated successfully:*\n` +
              `📧 ${newEmail}\n\n` +
              `_Type *MENU* to go back to the main menu._`),
          };
        }
        return {
          replyText:
            T(`⚠️ El texto no parece una dirección de correo válida.\n` +
            `Por favor escribí tu correo en formato *nombre@ejemplo.com*.\n\n` +
            `_Escribí *SALIR* para volver sin guardar._`, `⚠️ O texto não parece um endereço de e-mail válido.\n` +
            `Por favor, escreva seu e-mail no formato *nome@exemplo.com*.\n\n` +
            `_Escreva *SAIR* para voltar sem salvar._`, `⚠️ That doesn't look like a valid email address.\n` +
            `Please type your email in the format *name@example.com*.\n\n` +
            `_Type *EXIT* to go back without saving._`),
        };
      }

      // Sub-modo: Modificar Dirección
      if (subMode === 'ACTIVE_EDIT_ADDRESS') {
        const address = cleanText
          .replace(/^(mi dirección es|mi direccion es|vivo en|direccion|dirección|domicilio)\s*[:]?\s*/i, '')
          .trim();
        if (address.length >= 4) {
          await prisma.user.update({
            where: { id: user.id },
            data: { address },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Dirección actualizada con éxito:*\n` +
              `📍 ${address}\n\n` +
              `_Escribí *MENU* para volver al menú principal._`, `✅ *Endereço atualizado com sucesso:*\n` +
              `📍 ${address}\n\n` +
              `_Escreva *MENU* para voltar ao menu principal._`, `✅ *Address updated successfully:*\n` +
              `📍 ${address}\n\n` +
              `_Type *MENU* to go back to the main menu._`),
          };
        }
        return {
          replyText:
            T(`Por favor escribí una dirección válida (calle, número y/o ciudad).\n\n` +
            `_Escribí *SALIR* para volver sin guardar._`, `Por favor, escreva um endereço válido (rua, número e/ou cidade).\n\n` +
            `_Escreva *SAIR* para voltar sem salvar._`, `Please type a valid address (street, number and/or city).\n\n` +
            `_Type *EXIT* to go back without saving._`),
        };
      }

      // Sub-modo: Modificar Alergias
      if (subMode === 'ACTIVE_EDIT_ALLERGY') {
        let allergy = cleanText
          .replace(/^(mis alergias son|mi alergia es|alergias?|tengo alergia a|soy al[eé]rgico a)\s*[:]?\s*/i, '')
          .trim();
        if (allergy.length >= 2) {
          if (/^(ninguna|no tengo|ninguno|nada|sin alergias?)$/i.test(allergy)) {
            allergy = 'Ninguna declarada';
          }
          await prisma.user.update({
            where: { id: user.id },
            data: { severeAllergies: allergy },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Alergias actualizadas en tiempo real:*\n` +
              `⚠️ ${allergy}\n\n` +
              `Tu perfil público de rescate ya refleja este cambio.\n\n` +
              `_Escribí *MENU* para volver al menú principal._`, `✅ *Alergias atualizadas em tempo real:*\n` +
              `⚠️ ${allergy}\n\n` +
              `Seu perfil público de resgate já mostra essa alteração.\n\n` +
              `_Escreva *MENU* para voltar ao menu principal._`, `✅ *Allergies updated in real time:*\n` +
              `⚠️ ${allergy}\n\n` +
              `Your public rescue profile already reflects this change.\n\n` +
              `_Type *MENU* to go back to the main menu._`),
          };
        }
        return {
          replyText:
            T(`Por favor indicame tus alergias (ej: "Penicilina e Ibuprofeno") o escribí "Ninguna".\n\n` +
            `_Escribí *SALIR* para volver sin guardar._`, `Por favor, me informe suas alergias (ex: "Penicilina e Ibuprofeno") ou escreva "Nenhuma".\n\n` +
            `_Escreva *SAIR* para voltar sem salvar._`, `Please tell me your allergies (e.g. "Penicilina and Ibuprofeno") or type "None".\n\n` +
            `_Type *EXIT* to go back without saving._`),
        };
      }

      // Sub-modo: Modificar Condiciones
      if (subMode === 'ACTIVE_EDIT_CONDITIONS') {
        const label = await matchConditionLabel(cleanText);
        if (label) {
          const remove = isRemoveConditionCmd(cleanText);
          const next = await applyConditionChange(user.id, user.emergencyConditions, label, remove);
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Condiciones médicas actualizadas${remove ? ` — se sacó "${label}"` : ` — se agregó "${label}"`}:*\n\n` +
              (next.length ? next.map((c) => `• ${c}`).join('\n') : '_Ninguna declarada_') +
              `\n\n_Escribí *MENU* para volver al menú principal._`, `✅ *Condições médicas atualizadas${remove ? ` — removida "${label}"` : ` — adicionada "${label}"`}:*\n\n` +
              (next.length ? next.map((c) => `• ${c}`).join('\n') : '_Nenhuma declarada_') +
              `\n\n_Escreva *MENU* para voltar ao menu principal._`, `✅ *Medical conditions updated${remove ? ` — removed "${label}"` : ` — added "${label}"`}:*\n\n` +
              (next.length ? next.map((c) => `• ${c}`).join('\n') : '_None declared_') +
              `\n\n_Type *MENU* to go back to the main menu._`),
          };
        }
        return {
          replyText:
            T(`No identifiqué la condición médica. Podés indicar por ejemplo:\n` +
            `• _"Tengo Hipertensión"_\n• _"Agregar Diabetes"_\n• _"Ya no tengo Asma"_\n\n` +
            `_Escribí *SALIR* para volver sin guardar._`, `Não identifiquei a condição médica. Você pode indicar, por exemplo:\n` +
            `• _"Tenho Hipertensão"_\n• _"Adicionar Diabetes"_\n• _"Não tenho mais Asma"_\n\n` +
            `_Escreva *SAIR* para voltar sem salvar._`, `I couldn't identify the medical condition. You can say, for example:\n` +
            `• _"I have Hypertension"_\n• _"Add Diabetes"_\n• _"I no longer have Asthma"_\n\n` +
            `_Type *EXIT* to go back without saving._`),
        };
      }

      // Sub-modo: Modificar Identidad (Nombre o CI)
      if (subMode === 'ACTIVE_EDIT_IDENTITY') {
        const digitsOnly = cleanText.replace(/[^\d]/g, '');
        if (digitsOnly.length >= 5 && digitsOnly.length <= 12) {
          await prisma.user.update({
            where: { id: user.id },
            data: { ciNumber: digitsOnly },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Cédula de identidad actualizada con éxito:*\n` +
              `🪪 ${digitsOnly}\n\n` +
              `_Escribí *MENU* para volver al menú principal._`, `✅ *Documento de identidade atualizado com sucesso:*\n` +
              `🪪 ${digitsOnly}\n\n` +
              `_Escreva *MENU* para voltar ao menu principal._`, `✅ *ID card updated successfully:*\n` +
              `🪪 ${digitsOnly}\n\n` +
              `_Type *MENU* to go back to the main menu._`),
          };
        }

        const nameCandidate = cleanText
          .replace(/^(mi nombre es|me llamo|nombre correcto|nombre)\s*[:]?\s*/i, '')
          .replace(/[.!]+$/, '')
          .trim();

        if (nameCandidate.length >= 3 && !/\d/.test(nameCandidate)) {
          const name = nameCandidate.slice(0, 120);
          await prisma.user.update({
            where: { id: user.id },
            data: { fullName: name },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Nombre corregido con éxito:*\n` +
              `👤 ${name}\n\n` +
              `_Escribí *MENU* para volver al menú principal._`, `✅ *Nome corrigido com sucesso:*\n` +
              `👤 ${name}\n\n` +
              `_Escreva *MENU* para voltar ao menu principal._`, `✅ *Name corrected successfully:*\n` +
              `👤 ${name}\n\n` +
              `_Type *MENU* to go back to the main menu._`),
          };
        }

        return {
          replyText:
            T(`Por favor escribí tu nombre completo o tu número de cédula (sólo dígitos).\n\n` +
            `_Escribí *SALIR* para cancelar._`, `Por favor, escreva seu nome completo ou o número do seu documento (só dígitos).\n\n` +
            `_Escreva *SAIR* para cancelar._`, `Please type your full name or your ID card number (digits only).\n\n` +
            `_Type *EXIT* to cancel._`),
        };
      }

      // Sub-modo: Modificar Grupo Sanguíneo
      if (subMode === 'ACTIVE_EDIT_BLOOD') {
        // "A+", "o positivo", "AB -", "0+" (cero por la letra O). Antes el patrón
        // terminaba en \b y un "A+" a secas nunca coincidía: no se podía cambiar.
        const btMatch = cleanText.match(/(?:^|[^a-záéíóúñ])(ab|a|b|o|0)\s*(\+|-|–|positivo|negativo|pos\b|neg\b)/i);
        if (btMatch) {
          const sign = /pos/i.test(btMatch[2]) || btMatch[2] === '+' ? '+' : '-';
          const bloodType = `${btMatch[1].toUpperCase().replace('0', 'O')}${sign}`;
          await prisma.user.update({
            where: { id: user.id },
            data: { bloodType },
          });
          await updateState('ACTIVE_MEMBER', {});
          return {
            replyText:
              T(`✅ *Grupo sanguíneo actualizado con éxito:* ${bloodType}\n\n` +
              `_Escribí *MENU* para volver al menú principal._`, `✅ *Tipo sanguíneo atualizado com sucesso:* ${bloodType}\n\n` +
              `_Escreva *MENU* para voltar ao menu principal._`, `✅ *Blood type updated successfully:* ${bloodType}\n\n` +
              `_Type *MENU* to go back to the main menu._`),
          };
        }
        return {
          replyText:
            T(`Por favor indicá tu grupo sanguíneo válido (ej: *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
            `_Escribí *SALIR* para cancelar._`, `Por favor, informe um tipo sanguíneo válido (ex: *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
            `_Escreva *SAIR* para cancelar._`, `Please enter a valid blood type (e.g. *O+*, *O-*, *A+*, *A-*, *B+*, *B-*, *AB+*, *AB-*).\n\n` +
            `_Type *EXIT* to cancel._`),
        };
      }

      // Sub-modo: Actualización libre de perfil
      if (subMode === 'ACTIVE_FREE_UPDATE') {
        const updateRes = await handleProfileUpdate(cleanText);
        if (updateRes) return updateRes;
      }

      // Sub-modo: vincular el número real para poder entrar a la web. Algunos
      // WhatsApp exponen el chat como "@lid" (identidad enlazada, por privacidad)
      // en vez del número real — el bot igual funciona 100% por chat, pero el
      // registro queda guardado con el id del lid, no con un número marcable, y
      // el login web (que busca por número real) no lo encuentra. Este paso
      // verifica, con `onWhatsApp()`, que el número que tipeó el usuario
      // corresponde EXACTO a este mismo WhatsApp desde el que está escribiendo
      // ahora, antes de guardarlo — así nadie puede robarse otra cuenta tipeando
      // un número ajeno.
      if (subMode === 'ACTIVE_LINK_PHONE') {
        if (isResetCmd(cleanText)) {
          await updateState('ACTIVE_MEMBER', {});
          return { replyText: `${tr('Cancelado.', 'Oñemboyke.', 'Cancelado.', 'Cancelled.')}\n\n` };
        }
        const typed = cleanText.replace(/[^0-9]/g, '');
        if (!/^\d{7,15}$/.test(typed)) {
          return {
            replyText: T(`Ese no parece un número válido. Escribilo completo, con código de país y sin espacios ni guiones (ej: *595981123456*), o *SALIR* para cancelar.`, `Esse não parece um número válido. Escreva o número completo, com código do país e sem espaços nem hífens (ex: *595981123456*), ou *SAIR* para cancelar.`, `That doesn't look like a valid number. Type it in full, with the country code and no spaces or dashes (e.g. *595981123456*), or *EXIT* to cancel.`),
          };
        }
        const lookup = await whatsappBot.lookupNumber(typed);
        const typedLid = (lookup?.lid || '').split('@')[0];
        if (!lookup || lookup.exists === false || !typedLid || typedLid !== rawPhone) {
          return {
            replyText: T(`😕 Ese número no coincide con el WhatsApp desde el que me estás escribiendo ahora mismo. Tiene que ser exactamente este mismo. Probá de nuevo o escribí *SALIR*.`, `😕 Esse número não coincide com o WhatsApp de onde você está me escrevendo agora. Tem que ser exatamente este mesmo. Tente de novo ou escreva *SAIR*.`, `😕 That number doesn't match the WhatsApp you're messaging me from right now. It has to be exactly this same one. Try again or type *EXIT*.`),
          };
        }
        const clash = await prisma.user.findFirst({ where: { phoneNumber: typed, NOT: { id: user.id } }, select: { id: true } });
        if (clash) {
          return {
            replyText: T(`Ya existe otra cuenta con ese número en Bio-Pass. Escribí a ${config.supportEmail} para que lo resolvamos.`, `Já existe outra conta com esse número no Bio-Pass. Escreva para ${config.supportEmail} para resolvermos.`, `Another Bio-Pass account already uses that number. Write to ${config.supportEmail} so we can sort it out.`),
          };
        }
        await prisma.user.update({ where: { id: user.id }, data: { phoneNumber: typed, whatsappJid: lookup.lid || undefined } });
        await updateState('ACTIVE_MEMBER', {});
        return {
          replyText:
            T(`✅ *Listo, tu número quedó vinculado.*\n\n` +
            `Ya podés entrar a *bio-pass.cnid.com.py/login* con el número *${typed}* y tu PIN — no hace falta registrarte de nuevo, es la misma cuenta que ya creaste por acá.`, `✅ *Pronto, seu número foi vinculado.*\n\n` +
            `Agora você já pode entrar em *bio-pass.cnid.com.py/login* com o número *${typed}* e seu PIN — não precisa se cadastrar de novo, é a mesma conta que você já criou por aqui.`, `✅ *Done, your number is now linked.*\n\n` +
            `You can now sign in at *bio-pass.cnid.com.py/login* with the number *${typed}* and your PIN — no need to register again, it's the same account you already created here.`),
        };
      }

      // ===== A partir de acá subMode === 'ACTIVE_MEMBER' (menú) =====

      // Archivo suelto sin haber elegido opción → preguntar categoría
      if (msg.mediaBuffer) {
        const name = `pending_${user.id}_${Date.now()}.${extFrom(msg.mediaFilename, msg.mediaMimeType)}`;
        await StorageService.saveFile('medical_studies', name, msg.mediaBuffer);
        await updateState('ACTIVE_ASK_CATEGORY', { pendingUpload: { name, names: [name] } });
        return { replyText: askCategoryText(1) };
      }

      // ---------- Router de intención en lenguaje natural (texto o AUDIO) ----------
      // El titular puede decir cualquier cosa: "quiero cargar mi receta", "subime un
      // estudio", "alzá mi remedio", "ver mis horarios", "armar una cita", etc. — y va
      // a la misma acción que el número del menú.
      const LOAD =
        /\b(cargar|carg[aá]|subir|sub[ií]|subime|sube|alzar|alz[aá]|alzame|guardar|guard[aá]|a[ñn]adir|agregar|agreg[aá]|meter|anotar|anot[aá]|registrar|registr[aá]|adjuntar|adjunt[aá]|dar\s+de\s+alta|dale\s+de\s+alta)\b/;
      const VIEW = /\b(ver|mostr\w*|revisar|revis[aá]|mira[rá]?|consultar|consult[aá]|fijate|fij[aá]te|dame|pasame|mandame|list[aá]r?|cu[aá]l(es)?\s+son)\b/;
      const wantsLoad = LOAD.test(lc) && !VIEW.test(lc);

      // Registrar recordatorio / turno / medicación hablando. ANTES del menú numerado.
      // (NO si es un pedido de VER — eso va a la opción 5 más abajo.)
      const wantsView = VIEW.test(lc) && /\b(recordatorios?|horarios?|alarmas?|avisos?|turnos?|citas?)\b/.test(lc);
      // Una PREGUNTA por turnos/medicación SIN fecha/hora/intervalo NO arranca ningún alta
      // ("¿tengo cita agendada?", "quiero saber si tengo turno"). La contesta answerQuery.
      const looksLikeInfoQ =
        (/[?¿]/.test(cleanText) ||
          /^(que|qu[eé]|cual|cu[aá]l|cuando|cu[aá]ndo|tengo|ten[eé]s|hay|quiero\s+(saber|ver|consultar)|necesito\s+(saber|ver)|quisiera\s+(saber|ver)|me\s+gustar[ií]a\s+(saber|ver)|me\s+pod)/.test(lc)) &&
        /\b(turno|cita|consulta|hora\s+m[eé]dica|remedio|pastilla|medicaci|medicament|tomar|tomo)\b/.test(lc) &&
        !/\b(\d{1,2}[:h.]\d{2}|a\s+las?\s+\d{1,2}|\d{1,2}\s*\/\s*\d{1,2}|mañana|pasado\s+mañana|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|cada\s+\d|cada\s+(un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)\b|por\s+\d+\s*(d[ií]a|semana|mes|a[nñ]o))\b/.test(lc);
      if (looksLikeInfoQ && !VIEW.test(lc)) {
        const infoAns = await MedicationReminderService.answerQuery(user.id, cleanText, lang);
        if (infoAns) return { replyText: infoAns };
      }
      if (
        !wantsView && !looksLikeInfoQ && (
        /\b(quiero|necesito|quisiera|pod[eé]s|puedes|me\s+gustar[ií]a)\b.{0,35}\b(record\w*|recu[eé]rd\w*|alarma|aviso|avis\w*|agend\w*|program\w*|arm[aá]r?\s+(una|un)?\s*(cita|turno))\b/.test(lc) ||
        /\bhacerme\s+recordar\b/.test(lc) ||
        // PT / EN (sin IA no se entendían: "quero criar um lembrete", "remind me to…")
        /\b(quero|preciso|gostaria|criar|crie|cria|fazer|fa[cç]a|me\s+lembr\w*|novo|nova)\b.{0,30}\b(lembrete|lembrar|alarme)\b/.test(lc) ||
        /\b(remind\s+me|set\s+(up\s+)?(a\s+)?reminder|create\s+(a\s+)?reminder|new\s+reminder|add\s+(a\s+)?reminder|i\s+(want|need)\s+(a\s+)?reminder)\b/.test(lc) ||
        /\b(record\w*|recu[eé]rd\w*)\b.{0,45}\b(tom(ar|e|é|o)|pastilla|remedio|medic|c[aá]psula|dosis|inyecci|gotas?|jarabe|cada\s+\d|a\s+las?\s+\d|\d{1,2}[:h]\d)/.test(lc) ||
        /\b(pon(er|é|eme)|crear|cre[aá]|arm(ar|á|ame)|hacer|hac[eé]me|hagas?)\b.{0,25}\b(recordatorio|recordar|alarma|aviso)\b/.test(lc) ||
        /\b(tengo|sacar|saqu[eé]|agend\w*|reserv\w*|me\s+dieron|dan|me\s+agendaron|arm\w*|program\w*|anot\w*|registr\w*|pon\w*|crear|cre[aá])\b.{0,30}\b(cita|turno|consulta|hora\s+m[eé]dica)\b/.test(lc) ||
        /\b(cita|turno|consulta)\s+(nuev|m[eé]dic|con\s+(el|la|mi|dr|dra|doctor|traumat|cardi|ped|gine|derma|oftalm|neuro))/.test(lc) ||
        // "necesito registrar los horarios de medicamento", "voy a tomar cada 4 horas un ibuprofeno"
        /\b(necesito|quiero|voy\s+a|debo|tengo\s+que)\b.{0,45}\b(registrar|program\w*|configurar|anotar|poner|arm\w*|cargar\s+un\s+horario)\b.{0,30}\b(horario|recordatorio|toma\b|medic|remedio|pastilla)/.test(lc) ||
        /\bregistrar\s+(los\s+|el\s+|mi\s+|un\s+)?horario/.test(lc) ||
        (/\b(voy\s+a\s+tomar|tengo\s+que\s+tomar|debo\s+tomar|me\s+recetaron|me\s+indicaron)\b/.test(lc) &&
          (/\bcada\s+(?:\d{1,3}|un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\w+|veinte|veinti\w+|treinta)\s*(?:h|hs|hora|horas?|d[ií]as?)\b/.test(lc) ||
            /\b(a\s+las?\s+\d|\d{1,2}:\d{2}|\d+\s*veces?\s+(al|por)\s+d[ií]a)\b/.test(lc))) ||
        ((/\b(a\s+las?\s+\d|\d{1,2}:\d{2})\b/.test(lc) || !!MedicationReminderService.parseInterval(lc)) && !!MedicationReminderService.parse(cleanText)))
      ) {
        const parsedReq = await MedicationReminderService.parseReminderRequest(cleanText);
        return advanceRemind(parsedReq);
      }

      // "ya no tomo X" / "sacar X" → quitar de la medicación actual
      const stopMed = cleanText.match(/^\s*(?:ya no (?:tomo|uso)|dej[eé] de (?:tomar|usar)|sacar|quitar|eliminar|borrar)\s+(.{2,})/i);
      if (stopMed) {
        const { list, removed } = removeMedication(meds, stopMed[1].trim());
        if (removed.length) {
          await persistMeds(list);
          return { replyText: tr(`✅ Saqué de tu medicación: *${removed.join(', ')}*`, `✅ Aipe'a ne pohãgui: *${removed.join(', ')}*`, `✅ Tirei da sua medicação: *${removed.join(', ')}*`, `✅ Removed from your medication: *${removed.join(', ')}*`) };
        }
        return {
          replyText: tr(
            `No encontré "*${stopMed[1].trim()}*" en tu lista de medicación. Escribí *4* para ver tu perfil.`,
            `Ndajuhúi "*${stopMed[1].trim()}*". Ehai *4* rehecha hag̃ua ne perfil.`, `Não encontrei "*${stopMed[1].trim()}*" na sua lista de medicação. Escreva *4* para ver seu perfil.`, `I couldn't find "*${stopMed[1].trim()}*" in your medication list. Type *4* to see your profile.`
          ),
        };
      }

      // Detección en lenguaje natural de modificación de perfil antes del menú general:
      const isProfileEditIntent =
        /\b(cambiar|cambi[aá]|modific\w*|actualiz\w*|corregir|corrig\w*|editar|edit[aá]|nuevo\s+contacto|nueva\s+alergia|nuevo\s+correo|nueva\s+direcci[oó]n|nuevo\s+tel[eé]fono)\b/i.test(lc) &&
        !/\b(record\w*|alarma|aviso|turno|cita|horario|medicament|remedio|pastilla|receta|estudio|an[aá]lisis)\b/i.test(lc);

      if (!wantsView && !wantsLoad && isProfileEditIntent) {
        const editRes = await handleProfileUpdate(cleanText);
        if (editRes) return editRes;
      }

      // Menú numerado
      if (
        cleanText === '1' ||
        lc.includes('cargar medicamento') ||
        (wantsLoad &&
          /\b(medicament|medicaci[oó]n|remedio|pastilla|comprimido|c[aá]psula|f[aá]rmaco|lo\s+que\s+(tomo|estoy\s+tomando))/.test(lc) &&
          !/\b(record|recu[eé]rd|alarma|aviso|horario|cada\s+\d|a\s+las?\s+\d|receta|estudio|an[aá]lisis)/.test(lc))
      ) {
        await updateState('ACTIVE_UPLOAD_MED', {});
        return {
          replyText: tr(
            '💊 *Cargar medicamento*\n\nMandá una *foto* del medicamento (caja/blíster) o escribí *nombre + dosis + frecuencia*.\n_Ej: Losartán 50 mg, 1 vez al día_\n\n_Podés mandar varios. Escribí *LISTO* cuando termines._',
            '💊 *Emombe\'u pohã*\n\nEmondo peteĩ *ta\'anga* térã ehai *réra + dosis + mboýpa*.\n\n_Ehai *LISTO* rehóvo._', '💊 *Cadastrar medicamento*\n\nMande uma *foto* do medicamento (caixa/blister) ou escreva *nome + dose + frequência*.\n_Ex: Losartana 50 mg, 1 vez ao dia_\n\n_Você pode mandar vários. Escreva *PRONTO* quando terminar._', '💊 *Add medication*\n\nSend a *photo* of the medication (box/blister pack) or type *name + dose + frequency*.\n_E.g. Losartan 50 mg, once a day_\n\n_You can send several. Type *DONE* when you\'re finished._'
          ),
        };
      }
      if (
        cleanText === '2' ||
        (wantsLoad && /\b(recetas?|prescripci|indicaci[oó]n\s+m[eé]dica|f[oó]rmula\s+m[eé]dica)/.test(lc)) ||
        /\bcargar\s+receta\b/.test(lc)
      ) {
        await updateState('ACTIVE_UPLOAD_RX', {});
        return {
          replyText: tr(
            '📄 *Cargar receta*\n\nMandá la *foto o PDF* de la receta del médico.\nLeo los medicamentos y te ofrezco sumarlos a tu medicación actual.\n\n_Podés mandar varias. Escribí *LISTO* cuando termines._',
            '📄 *Emombe\'u receta*\n\nEmondo pe *ta\'anga térã PDF*.\n\n_Ehai *LISTO* rehóvo._', '📄 *Cadastrar receita*\n\nMande a *foto ou PDF* da receita do médico.\nLeio os medicamentos e ofereço adicioná-los à sua medicação atual.\n\n_Você pode mandar várias. Escreva *PRONTO* quando terminar._', '📄 *Add prescription*\n\nSend the *photo or PDF* of the doctor\'s prescription.\nI\'ll read the medications and offer to add them to your current medication.\n\n_You can send several. Type *DONE* when you\'re finished._'
          ),
        };
      }
      if (
        cleanText === '3' ||
        (wantsLoad &&
          /\b(estudios?|an[aá]lisis|laboratorio|radiograf\w*|placas?|tomograf\w*|ecograf\w*|electrocardiograma|electro|resonancia|informe\s+m[eé]dico|resultados?\s+(de\s+)?(lab|an[aá]lisis|estudio)|ex[aá]men(es)?\s+m[eé]dico|evaluaci[oó]n\s+m[eé]dica)\b/.test(lc) &&
          !/\breceta\b/.test(lc))
      ) {
        await updateState('ACTIVE_UPLOAD_STUDY', {});
        return {
          replyText: tr(
            '🧪 *Cargar estudio / evaluación médica*\n\nMandá la *foto o PDF* del análisis, radiografía, tomografía, ECG o informe.\nSe guarda tal cual en tu bóveda cifrada.\n\n_Podés mandar varios. Escribí *LISTO* cuando termines._',
            '🧪 *Emombe\'u estudio*\n\nEmondo pe *ta\'anga térã PDF*.\n\n_Ehai *LISTO* rehóvo._', '🧪 *Cadastrar exame / avaliação médica*\n\nMande a *foto ou PDF* da análise, radiografia, tomografia, ECG ou laudo.\nFica salvo do jeito que está no seu cofre criptografado.\n\n_Você pode mandar vários. Escreva *PRONTO* quando terminar._', '🧪 *Add test result / medical evaluation*\n\nSend the *photo or PDF* of the lab test, X-ray, CT scan, ECG or report.\nIt\'s saved as-is in your encrypted vault.\n\n_You can send several. Type *DONE* when you\'re finished._'
          ),
        };
      }
      if (
        cleanText === '4' ||
        /\b(mi\s+)?(perfil|ficha)\s+(m[eé]dic|cl[ií]nic|de\s+emergencia)/.test(lc) ||
        (VIEW.test(lc) && /\b(perfil|ficha\s+m[eé]dic|historial\s+(m[eé]dic|cl[ií]nic)|mis\s+datos\s+(m[eé]dic|cl[ií]nic)|lo\s+que\s+tengo\s+cargad|todo\s+lo\s+que\s+tengo)\b/.test(lc)) ||
        lc.includes('ver lo que tengo')
      ) {
        return { replyText: await profileSummary() };
      }
      // "cancelar reserva" desde el menú: libera las reservas que esperan el pago.
      if (isCancelBookingCmd(cleanText)) {
        const out = await cancelPendingBookings();
        await updateState('ACTIVE_APPOINTMENTS', { rdraft: null });
        return { replyText: out + '\n\n' + apptsMenuText(await listAppointments(), await pendingPayAppts()) };
      }
      // [6] Citas y turnos médicos
      if (
        cleanText === '6' ||
        (VIEW.test(lc) && /\b(mis?\s+)?(turnos?|citas?|consultas?)\b/.test(lc)) ||
        /\b(mis|los|las|cu[aá]les\s+son\s+mis)\s+(turnos?|citas?)\b/.test(lc) ||
        /^(citas?|turnos?|citas? m[eé]dicas?|turnos? m[eé]dicos?|agenda)$/.test(norm(cleanText))
      ) {
        await updateState('ACTIVE_APPOINTMENTS', { rdraft: null });
        return { replyText: apptsMenuText(await listAppointments(), await pendingPayAppts()) };
      }
      // [5] Recordatorios de medicación
      if (
        cleanText === '5' ||
        lc.includes('recordatorio') ||
        lc.includes('recordar') ||
        (VIEW.test(lc) && /\b(mis?\s+)?(horarios?|alarmas?|avisos?)\b/.test(lc)) ||
        /\b(mis?|los|cu[aá]les\s+son\s+mis)\s+(recordatorios?|horarios?|alarmas?)\b/.test(lc)
      ) {
        await updateState('ACTIVE_REMINDER', { rdraft: null });
        return { replyText: medsMenuText(await listMedReminders()) };
      }
      if (
        cleanText === '7' ||
        /\b(qr|q\.?r\.?|sticker|stickers|calcoman[ií]a|kit\s+(de\s+)?(emergencia|stickers|rescate)|c[oó]digo\s+(qr|de\s+emergencia|de\s+rescate)|mi\s+c[oó]digo)\b/.test(lc)
      ) {
        // El PDF va COMO ARCHIVO, nunca como link. El nombre real tiene guiones
        // bajos ("qr_stickers/sticker_<token>.pdf") y WhatsApp los toma como marca
        // de cursiva: se los comía del texto y el link que veía la persona
        // ("qrstickers/stickerd95c…") daba error. Además /uploads se sirve sin
        // sesión, así que mandar el archivo también es lo correcto en seguridad.
        return runDownload('STICKERS', ALL_DATES);
      }
      if (
        cleanText === '8' ||
        /^(8|editar|modificar|modificar perfil|cambiar perfil|actualizar perfil|editar datos|modificar datos|cambiar datos)$/i.test(norm(cleanText))
      ) {
        await updateState('ACTIVE_EDIT_MENU', {});
        return { replyText: await getEditMenuText() };
      }
      // [9] Descargar — abre el submenú de descargas (cada cosa por separado y con
      // rango de fechas). Un pedido en lenguaje natural que nombra algo PUNTUAL
      // ("mandame el estudio de sangre") sigue yendo derecho al archivo: pedirle el
      // período a quien ya dijo qué quiere es un paso de más.
      if (
        cleanText === '9' ||
        /\b(descarg\w*|baj\w*)\b.{0,30}\b(documentos?|estudios?|recetas?|an[aá]lisis|todo)\b/.test(lc)
      ) {
        const term = cleanText === '9' ? '' : docTermFrom(cleanText);
        if (term) return sendDocuments(docScopeFrom(cleanText), term);
        await updateState('ACTIVE_DOWNLOAD_MENU', { dl: null });
        return { replyText: downloadMenuText() };
      }
      if (
        cleanText === '10' ||
        lc.includes('soporte') ||
        /\b(hablar\s+con\s+(alguien|una\s+persona|un\s+humano|un\s+agente|un\s+asesor|atenci[oó]n)|atenci[oó]n\s+al\s+cliente|reclamo|queja|necesito\s+ayuda\s+de\s+(alguien|una\s+persona)|contacto\s+humano)\b/.test(lc)
      ) {
        return {
          replyText: tr(
            `💬 *Soporte Doorway Cortex Bio-Pass*\n\n` +
              `📧 Escribinos a:\n*${config.supportEmail}*\n\n` +
              `Contanos tu nombre, tu número de cédula y en qué te podemos ayudar (asistencia, tu cuenta, pagos o reclamos) y te respondemos por ese medio.\n\n` +
              `📞 También podés llamar al +595 21 500 000.\n\n` +
              `_Escribí *MENU* para volver a las opciones._`,
            `💬 *Soporte Bio-Pass*\n\n📧 *${config.supportEmail}*\n📞 +595 21 500 000\n\n_Ehai *MENU*._`, `💬 *Suporte Doorway Cortex Bio-Pass*\n\n` +
              `📧 Escreva para:\n*${config.supportEmail}*\n\n` +
              `Conte seu nome, o número do seu documento (RG/cédula) e em que podemos ajudar (assistência, sua conta, pagamentos ou reclamações) e respondemos por esse meio.\n\n` +
              `📞 Você também pode ligar para +595 21 500 000.\n\n` +
              `_Escreva *MENU* para voltar às opções._`, `💬 *Doorway Cortex Bio-Pass Support*\n\n` +
              `📧 Write to us at:\n*${config.supportEmail}*\n\n` +
              `Tell us your name, your ID card number and how we can help you (assistance, your account, payments or complaints) and we'll reply through that channel.\n\n` +
              `📞 You can also call +595 21 500 000.\n\n` +
              `_Type *MENU* to go back to the options._`
          ),
        };
      }

      // Consulta de estudios/recetas en lenguaje natural (también por audio):
      // "pasame mi estudio de próstata", "mandame los análisis de sangre", "mostrame la receta del cardiólogo".
      const askDoc = cleanText.match(
        /\b(pasame|pas[aá]|mandame|mand[aá]|env[ií]ame|env[ií]a|mostrame|mostr[aá]|dame|quiero ver|necesito|busc[aá]r?|ver|descargar|tra[eé]me|buscame)\b[\s\S]*?\b(estudios?|an[aá]lisis|resultados?|informes?|recetas?|medicamentos?|radiograf\w*|tomograf\w*|laboratorio|placas?|ecograf\w*|electro\w*|ex[aá]menes?)\b/i
      );
      if (askDoc) {
        return sendDocuments(docScopeFrom(cleanText), docTermFrom(cleanText));
      }

      // Heurística y procesamiento de lenguaje natural para actualización de perfil
      const profileResult = await handleProfileUpdate(cleanText, true);
      if (profileResult) return profileResult;

      // Última red antes de la IA general: una pregunta por citas/turnos se contesta
      // con los datos reales. La IA general, con el prompt guardado en /admin, llegó
      // a responder "No manejamos citas médicas" a "¿tengo alguna cita pendiente hoy?".
      if (/\b(citas?|turnos?|consultas?)\b/.test(norm(cleanText)) && !/\d{1,2}[:h.]\d{2}|a\s+las?\s+\d/.test(norm(cleanText))) {
        const dayF = /\bhoy\b/.test(norm(cleanText)) ? 'today' : /\bmanana\b/.test(norm(cleanText)) && !/de\s+la\s+manana/.test(norm(cleanText)) ? 'tomorrow' : null;
        return { replyText: await MedicationReminderService.upcomingAppointmentsText(user.id, dayF) };
      }

      {
        const ai = await askNiro(cleanText, { name: user.fullName || undefined, scope: 'MIEMBRO_ACTIVO', lang });
        if (ai) return { replyText: T(ai + '\n\n_Escribí *MENU* para ver las opciones._', ai + '\n\n_Escreva *MENU* para ver as opções._', ai + '\n\n_Type *MENU* to see the options._') };
      }

      // Menú por defecto del miembro activo
      return { replyText: activeMenu() };
    }

    // Cuenta pausada por baja voluntaria (no por falta de pago): sin multa ni pago
    // pendiente, solo espera que el titular quiera volver.
    if (user.status === 'PAUSED') {
      if (/^(reactivar|reactivame|reactiva|activar|volver|reactivate|activate)$/i.test(norm(cleanText))) {
        const latestSub = await prisma.subscription.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
        const stillValid = !!latestSub && latestSub.expiryDate > new Date();
        const newStatus = stillValid ? 'ACTIVE' : 'EXPIRED';
        // onboardingState solo se pisa a 'ACTIVE_MEMBER' si de verdad vuelve activo:
        // ese valor por sí solo ya destraba el menú completo del titular más abajo,
        // así que si en realidad venció mientras estaba en pausa, tiene que caer en
        // el flujo de pago (EXPIRED), no en el menú.
        await prisma.user.update({
          where: { id: user.id },
          data: newStatus === 'ACTIVE' ? { status: newStatus, onboardingState: 'ACTIVE_MEMBER' } : { status: newStatus },
        });
        if (latestSub) await prisma.subscription.update({ where: { id: latestSub.id }, data: { status: newStatus } });
        return BotStateMachine.handleMessage({ ...msg, body: 'MENU', routed: true });
      }
      return {
        replyText: tr(
          `⏸️ *Tu Bio-Pass está en pausa.*\n\nTu historial médico, estudios y recetas siguen intactos y a salvo — no se borró nada. Tu QR de emergencia está desactivado mientras estés en pausa.\n\n_Escribí *REACTIVAR* cuando quieras volver a usarlo._`,
          `⏸️ *Ne Bio-Pass opytu'u.*\n\n_Ehai *REACTIVAR* eju jeývo._`,
          `⏸️ *Seu Bio-Pass está em pausa.*\n\nSeu histórico, exames e receitas continuam intactos e seguros — nada foi apagado. Seu QR de emergência está desativado enquanto estiver em pausa.\n\n_Escreva *REATIVAR* quando quiser voltar a usá-lo._`,
          `⏸️ *Your Bio-Pass is paused.*\n\nYour medical history, studies and prescriptions are still intact and safe — nothing was deleted. Your emergency QR is deactivated while paused.\n\n_Type *REACTIVATE* whenever you want to come back._`
        ),
      };
    }

    // Vencido (todavía dentro de los 20 días de gracia) sin estado de miembro.
    if (user.status === 'EXPIRED') {
      if (msg.mediaBuffer) return receiveProof(msg.mediaBuffer, msg.mediaFilename, msg.mediaMimeType);
      return renewalInfo(tr(`⚠️ *Tu Bio-Pass está vencido.* Renovalo para mantener tu QR activo:`, `⚠️ *Ne Bio-Pass opáma.*`, `⚠️ *Seu Bio-Pass está vencido.* Renove para manter seu QR ativo:`, `⚠️ *Your Bio-Pass has expired.* Renew to keep your QR active:`));
    }

    {
      const ai = await askNiro(cleanText, { scope: 'PRE_REGISTRO' });
      if (ai) return { replyText: T(`${ai}\n\n_Escribí *MENU* para comenzar tu registro._`, `${ai}\n\n_Escreva *MENU* para começar seu cadastro._`, `${ai}\n\n_Type *MENU* to start your registration._`) };
    }
    return {
      replyText: T(`👋 Bienvenido a Bio-Pass. Escribí *MENU* para empezar.`, `👋 Bem-vindo ao Bio-Pass. Escreva 'MENU' para começar.`, `👋 Welcome to Bio-Pass. Type 'MENU' to get started.`),
    };
  }
}
