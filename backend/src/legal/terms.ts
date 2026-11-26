/**
 * Términos y Condiciones base de Doorway Cortex Bio-Pass, en ES / PT / EN.
 * Servido en GET /api/legal/terminos?lang=es|pt|en (HTML) y enlazado por el bot
 * en el registro y por la web (footer de la Landing) con el idioma del usuario.
 * Sin ?lang= se toma el Accept-Language del navegador; si no hay, español.
 * Guaraní no tiene versión propia → cae a español.
 * BORRADOR — revisar con asesoría legal antes de considerarlo definitivo.
 */
import { config } from '../config';

export const TERMS_VERSION = '2026-11-26';

export type TermsLang = 'es' | 'pt' | 'en';

/** Normaliza un código de idioma cualquiera (es, pt-BR, EN, gn…) a es|pt|en. */
export function termsLang(raw?: string | null): TermsLang {
  const l = String(raw || '').trim().toLowerCase();
  if (l.startsWith('pt')) return 'pt';
  if (l.startsWith('en')) return 'en';
  return 'es';
}

/** Elige el idioma a partir de ?lang= o, si no viene, del header Accept-Language. */
export function termsLangFromRequest(query?: unknown, acceptLanguage?: string): TermsLang {
  if (typeof query === 'string' && query.trim()) return termsLang(query);
  const first = String(acceptLanguage || '').split(',')[0];
  return termsLang(first);
}

/** URL pública de los Términos en el idioma dado (acepta ES/GN/PT/EN o es/pt/en). */
export function termsUrl(lang?: string | null): string {
  return `${config.baseUrl}/api/legal/terminos?lang=${termsLang(lang)}`;
}

const mail = () =>
  `<!--email_off--><a href="mailto:${config.supportEmail}">${config.supportEmail}</a><!--/email_off-->`;

interface TermsText {
  htmlLang: string;
  title: string;
  h1: string;
  subtitle: string;
  body: string;
  footer: string;
}

const TEXT: Record<TermsLang, () => TermsText> = {
  es: () => ({
    htmlLang: 'es',
    title: 'Términos y Condiciones — Doorway Cortex Bio-Pass',
    h1: 'Términos y Condiciones de Uso',
    subtitle: `Doorway Cortex Bio-Pass — Pasaporte Médico de Emergencia · Versión ${TERMS_VERSION} · Paraguay / Brasil`,
    body: `
      <h2>1. Objeto del servicio</h2>
      <p>Bio-Pass es un servicio digital que permite al usuario registrar datos médicos de emergencia,
      generar un código QR de rescate y almacenar estudios clínicos cifrados. <strong>No sustituye
      la atención médica profesional</strong> ni constituye un diagnóstico.</p>

      <h2>2. Identidad y cuenta</h2>
      <ul>
        <li>El usuario se identifica por su número de celular, validado por WhatsApp / código OTP.</li>
        <li>El PIN de 4 dígitos es la llave privada del usuario. Ni el equipo ni los administradores
        pueden ver el historial cifrado sin ese PIN.</li>
        <li>La Clave de Recuperación de 16 caracteres es el único medio de recuperar el acceso si se
        olvida el PIN. El usuario es responsable de guardarla. Su pérdida puede implicar la pérdida
        definitiva del acceso al historial cifrado.</li>
      </ul>

      <h2>3. Datos personales y de salud</h2>
      <ul>
        <li>El usuario autoriza el tratamiento de sus datos personales y de salud con la finalidad de
        prestar el servicio (Ley N° 6534/2020 de Paraguay; LGPD - Lei 13.709/2018 de Brasil; y
        estándares GDPR).</li>
        <li>Los datos de la ficha de emergencia (nombre, RH, alergias, condiciones, contacto) son
        visibles para cualquier persona que escanee el QR, por su naturaleza de rescate.</li>
        <li>Los estudios y el historial de consultas se almacenan cifrados y solo son legibles con el PIN.</li>
        <li>El usuario puede descargar todo su historial en cualquier momento (portabilidad de datos).</li>
      </ul>

      <h2>4. Suscripción, pagos y vencimiento</h2>
      <ul>
        <li>El servicio se activa con el pago del plan (mensual o anual). Hasta que el pago no se
        confirme, el QR no se genera. Durante promociones de lanzamiento la activación puede ser
        sin costo; al terminar la promoción se aplica el precio vigente del plan.</li>
        <li>Avisos de vencimiento por WhatsApp: 5, 3 y 1 día antes, el día del vencimiento y 3 días después.</li>
        <li>Período de gracia: durante los 20 días posteriores al vencimiento el servicio y el QR
        siguen funcionando.</li>
        <li>A los 20 días sin pago la cuenta queda <strong>en espera</strong>: el QR de emergencia se
        desactiva, pero los datos, estudios y recetas se conservan. <strong>No hay multa</strong>:
        al abonar la cuota normal todo se reactiva.</li>
        <li>La falta de pago no provoca el borrado de datos. Los datos solo se eliminan de forma
        física e irreversible cuando el propio usuario lo solicita y lo confirma, en cumplimiento
        de GDPR/LGPD.</li>
      </ul>

      <h2>5. Uso correcto</h2>
      <p>El usuario declara que los datos cargados son veraces y propios. Está prohibido cargar datos
      de terceros sin su consentimiento o contenido ilícito.</p>

      <h2>6. Limitación de responsabilidad</h2>
      <p>El servicio se presta "tal cual". Bio-Pass no garantiza disponibilidad ininterrumpida y no
      se responsabiliza por decisiones médicas tomadas a partir de la información mostrada, ni por
      datos inexactos cargados por el usuario.</p>

      <h2>7. Contacto</h2>
      <p>Consultas y ejercicio de derechos sobre datos personales: ${mail()}</p>`,
    footer: `Al continuar el registro y responder "ACEPTO", el usuario declara haber leído y aceptado
      estos Términos y Condiciones y la Política de Privacidad asociada.`,
  }),

  pt: () => ({
    htmlLang: 'pt-BR',
    title: 'Termos e Condições — Doorway Cortex Bio-Pass',
    h1: 'Termos e Condições de Uso',
    subtitle: `Doorway Cortex Bio-Pass — Passaporte Médico de Emergência · Versão ${TERMS_VERSION} · Paraguai / Brasil`,
    body: `
      <h2>1. Objeto do serviço</h2>
      <p>O Bio-Pass é um serviço digital que permite ao usuário registrar dados médicos de emergência,
      gerar um código QR de resgate e armazenar exames clínicos criptografados. <strong>Não substitui
      o atendimento médico profissional</strong> nem constitui um diagnóstico.</p>

      <h2>2. Identidade e conta</h2>
      <ul>
        <li>O usuário é identificado pelo seu número de celular, validado pelo WhatsApp / código OTP.</li>
        <li>O PIN de 4 dígitos é a chave privada do usuário. Nem a equipe nem os administradores
        podem ver o histórico criptografado sem esse PIN.</li>
        <li>A Chave de Recuperação de 16 caracteres é o único meio de recuperar o acesso caso o PIN
        seja esquecido. O usuário é responsável por guardá-la. Sua perda pode implicar a perda
        definitiva do acesso ao histórico criptografado.</li>
      </ul>

      <h2>3. Dados pessoais e de saúde</h2>
      <ul>
        <li>O usuário autoriza o tratamento dos seus dados pessoais e de saúde com a finalidade de
        prestar o serviço (Lei N° 6534/2020 do Paraguai; LGPD - Lei 13.709/2018 do Brasil; e
        padrões do GDPR).</li>
        <li>Os dados da ficha de emergência (nome, tipo sanguíneo/RH, alergias, condições, contato) são
        visíveis para qualquer pessoa que escanear o QR, por sua natureza de resgate.</li>
        <li>Os exames e o histórico de consultas são armazenados criptografados e só podem ser lidos com o PIN.</li>
        <li>O usuário pode baixar todo o seu histórico a qualquer momento (portabilidade de dados).</li>
      </ul>

      <h2>4. Assinatura, pagamentos e vencimento</h2>
      <ul>
        <li>O serviço é ativado com o pagamento do plano (mensal ou anual). Enquanto o pagamento não
        for confirmado, o QR não é gerado. Durante promoções de lançamento a ativação pode ser
        gratuita; ao final da promoção aplica-se o preço vigente do plano.</li>
        <li>Avisos de vencimento pelo WhatsApp: 5, 3 e 1 dia antes, no dia do vencimento e 3 dias depois.</li>
        <li>Período de carência: durante os 20 dias seguintes ao vencimento, o serviço e o QR
        continuam funcionando.</li>
        <li>Após 20 dias sem pagamento, a conta fica <strong>em espera</strong>: o QR de emergência é
        desativado, mas os dados, exames e receitas são preservados. <strong>Não há multa</strong>:
        ao pagar a mensalidade normal, tudo é reativado.</li>
        <li>A falta de pagamento não causa a exclusão dos dados. Os dados só são excluídos de forma
        física e irreversível quando o próprio usuário solicita e confirma, em conformidade com o
        GDPR/LGPD.</li>
      </ul>

      <h2>5. Uso correto</h2>
      <p>O usuário declara que os dados cadastrados são verdadeiros e próprios. É proibido cadastrar
      dados de terceiros sem o seu consentimento ou conteúdo ilícito.</p>

      <h2>6. Limitação de responsabilidade</h2>
      <p>O serviço é prestado "no estado em que se encontra". O Bio-Pass não garante disponibilidade
      ininterrupta e não se responsabiliza por decisões médicas tomadas a partir das informações
      exibidas, nem por dados inexatos cadastrados pelo usuário.</p>

      <h2>7. Contato</h2>
      <p>Dúvidas e exercício de direitos sobre dados pessoais: ${mail()}</p>`,
    footer: `Ao continuar o cadastro e responder "ACEITO", o usuário declara ter lido e aceitado
      estes Termos e Condições e a Política de Privacidade associada.`,
  }),

  en: () => ({
    htmlLang: 'en',
    title: 'Terms and Conditions — Doorway Cortex Bio-Pass',
    h1: 'Terms and Conditions of Use',
    subtitle: `Doorway Cortex Bio-Pass — Emergency Medical Passport · Version ${TERMS_VERSION} · Paraguay / Brazil`,
    body: `
      <h2>1. Purpose of the service</h2>
      <p>Bio-Pass is a digital service that allows the user to record emergency medical data,
      generate a rescue QR code and store encrypted clinical records. <strong>It does not replace
      professional medical care</strong> and does not constitute a diagnosis.</p>

      <h2>2. Identity and account</h2>
      <ul>
        <li>The user is identified by their mobile number, verified via WhatsApp / OTP code.</li>
        <li>The 4-digit PIN is the user's private key. Neither the team nor the administrators
        can view the encrypted history without that PIN.</li>
        <li>The 16-character Recovery Key is the only way to regain access if the PIN is forgotten.
        The user is responsible for keeping it safe. Losing it may result in permanent loss of
        access to the encrypted history.</li>
      </ul>

      <h2>3. Personal and health data</h2>
      <ul>
        <li>The user authorizes the processing of their personal and health data for the purpose of
        providing the service (Paraguay Law No. 6534/2020; Brazil's LGPD - Law 13,709/2018; and
        GDPR standards).</li>
        <li>The emergency card data (name, blood type/Rh, allergies, conditions, contact) is visible
        to anyone who scans the QR code, given its rescue purpose.</li>
        <li>Clinical records and consultation history are stored encrypted and can only be read with the PIN.</li>
        <li>The user can download their entire history at any time (data portability).</li>
      </ul>

      <h2>4. Subscription, payments and expiration</h2>
      <ul>
        <li>The service is activated upon payment of the plan (monthly or yearly). Until the payment
        is confirmed, the QR code is not generated. During launch promotions activation may be
        free of charge; once the promotion ends, the plan's current price applies.</li>
        <li>Expiration notices via WhatsApp: 5, 3 and 1 day before, on the expiration date and 3 days after.</li>
        <li>Grace period: for the 20 days following expiration, the service and the QR code keep
        working.</li>
        <li>After 20 days without payment, the account is put <strong>on hold</strong>: the emergency
        QR code is deactivated, but data, clinical records and prescriptions are kept.
        <strong>There is no penalty</strong>: paying the regular fee reactivates everything.</li>
        <li>Non-payment does not cause data deletion. Data is only physically and irreversibly
        deleted when the user requests and confirms it, in compliance with GDPR/LGPD.</li>
      </ul>

      <h2>5. Proper use</h2>
      <p>The user declares that the data entered is truthful and their own. Uploading third-party
      data without their consent, or unlawful content, is prohibited.</p>

      <h2>6. Limitation of liability</h2>
      <p>The service is provided "as is". Bio-Pass does not guarantee uninterrupted availability and
      is not liable for medical decisions made based on the information displayed, nor for
      inaccurate data entered by the user.</p>

      <h2>7. Contact</h2>
      <p>Questions and exercise of personal data rights: ${mail()}</p>`,
    footer: `By continuing the registration and replying "I ACCEPT", the user declares that they have
      read and accepted these Terms and Conditions and the associated Privacy Policy.`,
  }),
};

const LANG_LABELS: Array<[TermsLang, string]> = [
  ['es', '🇵🇾 Español'],
  ['pt', '🇧🇷 Português'],
  ['en', '🇬🇧 English'],
];

/** HTML completo de los Términos en el idioma pedido, con selector de idioma arriba. */
export function renderTermsHtml(lang: TermsLang = 'es'): string {
  const t = TEXT[lang]();
  const switcher = LANG_LABELS.map(([code, label]) =>
    code === lang
      ? `<span class="lang on" aria-current="true">${label}</span>`
      : `<a class="lang" href="?lang=${code}" hreflang="${code}">${label}</a>`
  ).join('');
  return `<!doctype html>
<html lang="${t.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t.title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin:0; font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:#f6f7f9; color:#1a1a1a; }
  @media (prefers-color-scheme: dark){ body{ background:#0f1115; color:#e6e6e6; } .card{ background:#171a21 !important; border-color:#2a2f3a !important; } .lang{ border-color:#2a2f3a; } }
  .wrap { max-width: 760px; margin: 0 auto; padding: 32px 20px 64px; }
  .card { background:#fff; border:1px solid #e5e7eb; border-radius:16px; padding:28px 26px; }
  .langs { display:flex; flex-wrap:wrap; gap:8px; margin:0 0 18px; }
  .lang { font-size:.85rem; padding:4px 12px; border:1px solid #e5e7eb; border-radius:999px; color:inherit; text-decoration:none; }
  .lang.on { background:#0d9488; border-color:#0d9488; color:#fff; font-weight:600; }
  h1 { font-size: 1.5rem; margin:.2em 0 .1em; }
  h2 { font-size: 1.05rem; margin:1.6em 0 .4em; }
  .muted { color:#6b7280; font-size:.85rem; }
  ul { padding-left: 1.2em; }
  li { margin:.3em 0; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <nav class="langs">${switcher}</nav>
      <h1>${t.h1}</h1>
      <p class="muted">${t.subtitle}</p>
${t.body}

      <p class="muted" style="margin-top:2em">${t.footer}</p>
    </div>
  </div>
</body>
</html>`;
}

/** Compatibilidad: versión en español. */
export const TERMS_HTML = renderTermsHtml('es');
