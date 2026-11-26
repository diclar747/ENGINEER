import nodemailer, { Transporter } from 'nodemailer';
import { prisma } from '../database/prisma';
import { config } from '../config';
import { pick, localeFor } from '../config/i18n';

export type EmailTemplate = 'invoice' | 'vault_backup' | 'welcome' | 'generic';

interface SendArgs {
  to: string;
  subject: string;
  template: EmailTemplate;
  html: string;
  text?: string;
}

let transporter: Transporter | null = null;
function getTransport(): Transporter | null {
  if (!config.email.enabled) return null;
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: config.email.host,
    port: config.email.port,
    secure: config.email.secure,
    auth: config.email.user ? { user: config.email.user, pass: config.email.pass } : undefined,
  });
  return transporter;
}

function shell(bodyHtml: string, lang?: string | null): string {
  const auto = pick(lang, { es: 'Este es un mensaje automático.', pt: 'Esta é uma mensagem automática.', en: 'This is an automated message.' });
  return `<!doctype html><html><body style="margin:0;background:#0b1220;padding:24px;font-family:Segoe UI,Roboto,Arial,sans-serif">
  <div style="max-width:560px;margin:0 auto;background:#111827;border:1px solid #1f2937;border-radius:16px;overflow:hidden">
    <div style="background:linear-gradient(135deg,#e11d48,#f59e0b);padding:18px 24px;color:#fff;font-weight:800;letter-spacing:.5px">
      DOORWAY CORTEX · BIO-PASS
    </div>
    <div style="padding:24px;color:#e5e7eb;font-size:14px;line-height:1.6">${bodyHtml}</div>
    <div style="padding:16px 24px;color:#6b7280;font-size:11px;border-top:1px solid #1f2937">
      Doorway Cortex Bio-Pass · Mobile Health Passport · ${auto}
    </div>
  </div></body></html>`;
}

export class EmailService {
  static get enabled(): boolean {
    return config.email.enabled;
  }

  /** Sends (or logs, if SMTP is not configured) and always records an EmailLog row. */
  static async send(args: SendArgs): Promise<{ status: 'SENT' | 'FAILED' | 'LOGGED' }> {
    const t = getTransport();
    if (!t) {
      console.log(`📧 [EMAIL:LOGGED -> ${args.to}] ${args.subject} (SMTP no configurado)`);
      await prisma.emailLog.create({
        data: { to: args.to, subject: args.subject, template: args.template, status: 'LOGGED' },
      });
      return { status: 'LOGGED' };
    }
    try {
      await t.sendMail({
        from: config.email.from,
        to: args.to,
        subject: args.subject,
        text: args.text || args.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        html: args.html,
      });
      await prisma.emailLog.create({
        data: { to: args.to, subject: args.subject, template: args.template, status: 'SENT' },
      });
      return { status: 'SENT' };
    } catch (err: any) {
      console.error(`📧 [EMAIL:FAILED -> ${args.to}]`, err?.message || err);
      await prisma.emailLog.create({
        data: {
          to: args.to,
          subject: args.subject,
          template: args.template,
          status: 'FAILED',
          error: String(err?.message || err).slice(0, 480),
        },
      });
      return { status: 'FAILED' };
    }
  }

  static sendInvoice(to: string, data: {
    fullName: string;
    plan: string;
    amountFormatted: string;
    referenceCode: string;
    paidAt: Date;
    emergencyUrl: string;
    lang?: string | null;
  }) {
    const L = (es: string, pt: string, en: string) => pick(data.lang, { es, pt, en });
    const when = data.paidAt.toLocaleString(localeFor(data.lang), { timeZone: config.timezone });
    const row = (k: string, v: string, extra = '') => `<tr><td style="padding:6px 0;color:#9ca3af">${k}</td><td style="text-align:right${extra}">${v}</td></tr>`;
    const html = shell(`
      <h2 style="margin:0 0 8px;color:#fff">${L('Pago confirmado ✅', 'Pagamento confirmado ✅', 'Payment confirmed ✅')}</h2>
      <p>${L(
        `Hola ${data.fullName || ''}, recibimos tu pago y tu Bio-Pass está <b>activo</b>.`,
        `Olá ${data.fullName || ''}, recebemos seu pagamento e seu Bio-Pass está <b>ativo</b>.`,
        `Hi ${data.fullName || ''}, we received your payment and your Bio-Pass is <b>active</b>.`
      )}</p>
      <table style="width:100%;border-collapse:collapse;margin:16px 0">
        ${row(L('Plan', 'Plano', 'Plan'), data.plan)}
        ${row(L('Monto', 'Valor', 'Amount'), `<b>${data.amountFormatted}</b>`)}
        ${row(L('Referencia', 'Referência', 'Reference'), data.referenceCode, ';font-family:monospace')}
        ${row(L('Fecha', 'Data', 'Date'), when)}
      </table>
      <p>${L('Tu enlace público de emergencia:', 'Seu link público de emergência:', 'Your public emergency link:')}<br><a href="${data.emergencyUrl}" style="color:#fb7185">${data.emergencyUrl}</a></p>
      <p style="color:#9ca3af;font-size:12px">${L(
        'Este comprobante sirve como constancia de pago del servicio.',
        'Este comprovante serve como prova de pagamento do serviço.',
        'This receipt serves as proof of payment for the service.'
      )}</p>
    `, data.lang);
    return this.send({ to, subject: `Bio-Pass — ${L('comprobante de pago', 'comprovante de pagamento', 'payment receipt')} ${data.referenceCode}`, template: 'invoice', html });
  }

  static sendVaultBackup(to: string, data: { fullName: string; downloadUrl: string; expiresAt: Date; lang?: string | null }) {
    const L = (es: string, pt: string, en: string) => pick(data.lang, { es, pt, en });
    const exp = data.expiresAt.toLocaleString(localeFor(data.lang), { timeZone: config.timezone });
    const html = shell(`
      <h2 style="margin:0 0 8px;color:#fff">${L('Tu respaldo está listo 📦', 'Seu backup está pronto 📦', 'Your backup is ready 📦')}</h2>
      <p>${L(
        `Hola ${data.fullName || ''}, generaste una exportación completa de tu historial.`,
        `Olá ${data.fullName || ''}, você gerou uma exportação completa do seu histórico.`,
        `Hi ${data.fullName || ''}, you generated a full export of your history.`
      )}</p>
      <p style="margin:16px 0">
        <a href="${data.downloadUrl}" style="background:#e11d48;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:700">
          ${L('Descargar archivo cifrado', 'Baixar arquivo criptografado', 'Download encrypted file')}
        </a>
      </p>
      <p style="color:#9ca3af;font-size:12px">${L(
        `El archivo ZIP está protegido con tu PIN de 4 dígitos (cifrado AES-256). El enlace vence el ${exp}.`,
        `O arquivo ZIP está protegido com o seu PIN de 4 dígitos (criptografia AES-256). O link expira em ${exp}.`,
        `The ZIP file is protected with your 4-digit PIN (AES-256 encryption). The link expires on ${exp}.`
      )}</p>
      <p style="color:#9ca3af;font-size:12px">${L(
        `Si al abrirlo tu computadora dice que el archivo está "dañado" o "inválido", no es un error de la descarga: el
        descompresor nativo de Windows o Mac no soporta cifrado AES-256. Instalá <strong>7-Zip</strong> (Windows,
        gratis en 7-zip.org) o <strong>Keka</strong> (Mac, gratis en keka.io) y abrilo con esa app usando tu PIN.`,
        `Se ao abrir o seu computador disser que o arquivo está "danificado" ou "inválido", não é um erro do download: o
        descompactador nativo do Windows ou do Mac não suporta criptografia AES-256. Instale o <strong>7-Zip</strong> (Windows,
        grátis em 7-zip.org) ou o <strong>Keka</strong> (Mac, grátis em keka.io) e abra com esse app usando o seu PIN.`,
        `If your computer says the file is "damaged" or "invalid" when you open it, the download is fine: the built-in
        Windows or Mac unzip tool doesn't support AES-256 encryption. Install <strong>7-Zip</strong> (Windows,
        free at 7-zip.org) or <strong>Keka</strong> (Mac, free at keka.io) and open it with that app using your PIN.`
      )}</p>
    `, data.lang);
    return this.send({ to, subject: `Bio-Pass — ${L('descarga de tu historial completo', 'download do seu histórico completo', 'your full history download')}`, template: 'vault_backup', html });
  }
}
