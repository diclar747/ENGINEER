import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams, Link, useNavigate } from 'react-router-dom';
import { api } from '../utils/api';
import { useLang, tr } from '../i18n';
import {
  CreditCard,
  Copy,
  Check,
  Loader2,
  ShieldCheck,
  QrCode,
  Landmark,
  ArrowRight,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';

interface Order {
  referenceCode: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED';
  gateway: string;
  paymentMethod: string;
  amount: number;
  currency: string;
  formattedAmount: string;
  plan?: string;
  aliasInfo?: string | null;
  pixPayload?: string | null;
  pixQrImage?: string | null;
  pixKey?: string;
  externalRedirect?: string;
  bancardProcessId?: string;
  bancardBaseUrl?: string;
  expiresAt?: string | null;
  customerName?: string | null;
}

declare global {
  interface Window {
    Bancard?: { Checkout?: { createForm: (id: string, processId: string, styles?: unknown) => void; destroy?: () => void } };
  }
}

const CopyButton: React.FC<{ text: string; label?: string }> = ({ text, label }) => {
  const { t } = useLang();
  const [done, setDone] = useState(false);
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1800);
        } catch {
          /* noop */
        }
      }}
      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-muted hover:bg-muted text-xs font-semibold text-fg border border-line transition-colors"
    >
      {done ? <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />}
      <span>{done ? t('¡Copiado!', 'Copiado!', 'Copied!') : (label ?? t('Copiar', 'Copiar', 'Copy'))}</span>
    </button>
  );
};

export const Checkout: React.FC = () => {
  const [params] = useSearchParams();
  const { t } = useLang();
  const ref = params.get('ref') || '';
  const returnStatus = params.get('status');

  const [order, setOrder] = useState<Order | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const poll = useRef<number | null>(null);

  const fetchOrder = useCallback(async () => {
    if (!ref) {
      setError(tr('Falta el código de referencia (?ref=...).', 'Falta o código de referência (?ref=...).', 'Missing reference code (?ref=...).'));
      setLoading(false);
      return;
    }
    try {
      const { data } = await api.get(`/payments/${encodeURIComponent(ref)}`);
      setOrder(data);
    } catch (err: any) {
      setError(err?.response?.data?.error || tr('No se encontró la orden de pago.', 'Ordem de pagamento não encontrada.', 'Payment order not found.'));
    } finally {
      setLoading(false);
    }
  }, [ref]);

  useEffect(() => {
    fetchOrder();
    poll.current = window.setInterval(fetchOrder, 4000);
    return () => {
      if (poll.current) window.clearInterval(poll.current);
    };
  }, [fetchOrder]);

  const navigate = useNavigate();
  useEffect(() => {
    if (order?.status === 'PAID') {
      if (poll.current) window.clearInterval(poll.current);
      const tid = window.setTimeout(() => navigate('/dashboard'), 5000);
      return () => window.clearTimeout(tid);
    }
  }, [order?.status, navigate]);

  // Bancard: el process_id vence a los pocos minutos, así que al abrir esta página pedimos una
  // sesión FRESCA (POST /payments/:ref/bancard-session) y montamos su formulario con el SDK
  // `bancard-checkout-4.0.0.js` (tarjeta + QR real de Bancard adentro). NO hay página propia
  // navegable ni QR de link: `/checkout/new/<id>` da 404. Al terminar, Bancard vuelve al
  // return_url y el webhook activa la cuenta — el polling de esta página refleja el PAID.
  const [bancard, setBancard] = useState<{ processId: string; baseUrl: string } | null>(null);
  const [bancardErr, setBancardErr] = useState(false);
  const bancardAsked = useRef(false);
  const iframeMounted = useRef(false);

  // 1) Pedimos una sesión FRESCA de Bancard (process_id nuevo, así no está vencido).
  useEffect(() => {
    if (order?.gateway !== 'BANCARD' || order?.status === 'PAID' || bancardAsked.current) return;
    bancardAsked.current = true;
    api
      .post(`/payments/${encodeURIComponent(ref)}/bancard-session`)
      .then((r) => {
        if (r.data?.status === 'PAID') { fetchOrder(); return; }
        setBancard({ processId: r.data.processId, baseUrl: r.data.bancardBaseUrl });
      })
      .catch(() => setBancardErr(true));
  }, [order?.gateway, order?.status, ref, fetchOrder]);

  // 2) Con el process_id fresco, montamos el iframe de Bancard (dibuja su form de tarjeta + su QR
  //    real adentro). Al completar, Bancard navega la ventana al return_url.
  useEffect(() => {
    if (!bancard?.processId || !bancard?.baseUrl || iframeMounted.current) return;
    iframeMounted.current = true;
    const styles = {
      'form-background-color': '#ffffff', 'button-background-color': '#0d9488',
      'button-text-color': '#ffffff', 'button-border-color': '#0d9488',
      'input-background-color': '#ffffff', 'input-text-color': '#111111', 'input-placeholder-color': '#9ca3af',
    };
    const render = () => {
      try { window.Bancard?.Checkout?.createForm('bancard-container', bancard.processId, styles); }
      catch (e) { console.error('[bancard] createForm', e); }
    };
    const src = `${bancard.baseUrl}/checkout/javascript/dist/bancard-checkout-4.0.0.js`;
    if (window.Bancard?.Checkout) render();
    else if (!document.querySelector(`script[src="${src}"]`)) {
      const s = document.createElement('script');
      s.src = src; s.async = true; s.onload = render;
      document.head.appendChild(s);
    } else {
      const iv = window.setInterval(() => { if (window.Bancard?.Checkout) { window.clearInterval(iv); render(); } }, 200);
      window.setTimeout(() => window.clearInterval(iv), 10000);
    }
    return () => { try { window.Bancard?.Checkout?.destroy?.(); } catch { /* noop */ } iframeMounted.current = false; };
  }, [bancard?.processId, bancard?.baseUrl]);

  if (loading) {
    return (
      <div className="max-w-lg mx-auto px-4 sm:px-6 lg:px-8 py-16 text-center">
        <Loader2 className="w-8 h-8 text-teal-600 dark:text-teal-400 animate-spin mx-auto" />
      </div>
    );
  }

  if (error || !order) {
    return (
      <div className="max-w-lg mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <div className="rounded-3xl border border-line bg-card p-8 text-center shadow-2xl">
          <AlertTriangle className="w-12 h-12 text-amber-600 dark:text-amber-400 mx-auto mb-3" />
          <h1 className="text-lg font-bold text-fg">{t('Orden no disponible', 'Ordem indisponível', 'Order not available')}</h1>
          <p className="mt-1 text-sm text-fg-muted">{error}</p>
        </div>
      </div>
    );
  }

  const isPY = order.currency === 'PYG';
  const paid = order.status === 'PAID';

  return (
    <div className="max-w-lg mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10 space-y-6 pb-20">
      <div className="text-center">
        <div className="inline-flex p-3 rounded-2xl bg-teal-500/10 border border-teal-500/20 text-teal-600 dark:text-teal-400 mb-3 shadow-inner">
          <CreditCard className="w-6 h-6" />
        </div>
        <h1 className="text-2xl font-black text-fg tracking-tight">{t('Pago de tu Bio-Pass', 'Pagamento do seu Bio-Pass', 'Your Bio-Pass payment')}</h1>
        <p className="text-xs text-fg-muted mt-1">
          Ref <span className="font-mono text-teal-600 dark:text-teal-300">{order.referenceCode}</span>
          {order.customerName ? ` · ${order.customerName}` : ''}
        </p>
      </div>

      {returnStatus === 'cancel' && !paid && (
        <div className="rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-500/30 text-xs text-amber-600 dark:text-amber-300 p-3.5 text-center">
          {t('Cancelaste el proceso de pago. Puedes reintentar a continuación.', 'Você cancelou o processo de pagamento. Pode tentar de novo abaixo.', 'You cancelled the payment process. You can try again below.')}
        </div>
      )}
      {(returnStatus === 'pending' || returnStatus === 'error') && !paid && (
        <div className="rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-500/30 text-xs text-amber-700 dark:text-amber-300 p-3.5 text-center">
          {t('Recibimos tu vuelta de la pasarela. Si ya pagaste, tu Bio-Pass se activa en unos segundos apenas Bancard confirme — esta página se actualiza sola.', 'Recebemos seu retorno do gateway. Se você já pagou, seu Bio-Pass é ativado em alguns segundos assim que a Bancard confirmar — esta página se atualiza sozinha.', 'We got you back from the payment gateway. If you already paid, your Bio-Pass activates within seconds as soon as Bancard confirms — this page updates by itself.')}
        </div>
      )}

      {/* Amount card */}
      <div className="rounded-3xl border border-line bg-card p-6 shadow-xl">
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs text-fg-muted uppercase tracking-wider font-bold">
              {order.plan === 'ANNUAL' ? t('Plan Anual', 'Plano Anual', 'Annual Plan') : order.plan === 'MONTHLY' ? t('Plan Mensual', 'Plano Mensal', 'Monthly Plan') : 'Bio-Pass'}
            </p>
            <p className="text-3xl font-black text-fg mt-1">{order.formattedAmount}</p>
          </div>
          <span
            className={`px-3 py-1 rounded-full text-xs font-bold border ${
              paid
                ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/15 text-amber-600 dark:text-amber-300 border-amber-500/30'
            }`}
          >
            {paid ? t('PAGADO', 'PAGO', 'PAID') : t('PENDIENTE', 'PENDENTE', 'PENDING')}
          </span>
        </div>
        <p className="mt-3 text-xs text-fg-muted font-medium">{t('Método', 'Método', 'Method')}: {order.paymentMethod}</p>
      </div>

      {paid ? (
        <div className="rounded-3xl border border-emerald-500/30 bg-emerald-500/[0.08] p-8 text-center shadow-2xl animate-fadeIn">
          <CheckCircle2 className="w-14 h-14 text-emerald-600 dark:text-emerald-400 mx-auto mb-3" />
          <h2 className="text-xl font-black text-fg">{t('¡Gracias por tu compra!', 'Obrigado pela sua compra!', 'Thank you for your purchase!')}</h2>
          <p className="mt-2 text-sm text-fg-soft leading-relaxed">
            {t('Tu suscripción', 'Sua assinatura', 'Your')} <b>Bio-Pass</b> {t('quedó', 'está', 'subscription is now')} <b>{t('activa', 'ativa', 'active')}</b>. {t('Recibiste el comprobante, tu QR de emergencia y el kit de stickers por WhatsApp.', 'Você recebeu o comprovante, seu QR de emergência e o kit de adesivos pelo WhatsApp.', 'You received the receipt, your emergency QR and the sticker kit via WhatsApp.')}
          </p>
          <p className="mt-1 text-xs text-fg-muted">{t('Te llevamos a tu panel…', 'Levando você ao seu painel…', 'Taking you to your dashboard…')}</p>
          <Link
            to="/dashboard"
            className="mt-5 inline-flex items-center gap-2 px-6 py-3 rounded-2xl bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 text-white text-sm font-black shadow-lg shadow-teal-500/25"
          >
            <span>{t('Ir a Mi Panel ahora', 'Ir ao Meu Painel agora', 'Go to My Dashboard now')}</span>
            <ArrowRight className="w-4 h-4" />
          </Link>
        </div>
      ) : (
        <>
          {/* Bancard — formulario embebido con el SDK (tarjeta + QR real de Bancard adentro).
              No hay página propia navegable: `/checkout/new/<id>` da 404. */}
          {order.gateway === 'BANCARD' && (
            <div className="rounded-3xl border border-line bg-card p-5 space-y-3 shadow-xl">
              <h3 className="text-sm font-bold text-fg flex items-center gap-2">
                <CreditCard className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t('Pagar con Bancard — tarjeta o QR', 'Pagar com Bancard — cartão ou QR', 'Pay with Bancard — card or QR')}</span>
              </h3>
              {!bancard && !bancardErr && (
                <p className="text-xs text-fg-muted flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" />{t('Generando pago seguro…', 'Gerando pagamento seguro…', 'Generating secure payment…')}</p>
              )}
              {bancardErr && (
                <p className="text-xs text-rose-600 dark:text-rose-400">{t('No se pudo iniciar el pago con Bancard. Reintentá en unos minutos o usá la transferencia SIPAP de abajo.', 'Não foi possível iniciar o pagamento com a Bancard. Tente de novo em alguns minutos ou use a transferência SIPAP abaixo.', 'Could not start the Bancard payment. Try again in a few minutes or use the SIPAP transfer below.')}</p>
              )}
              {bancard && (
                <>
                  {/* Bancard dibuja acá su propio formulario de tarjeta + su QR real de pago */}
                  <div id="bancard-container" className="min-h-[420px] w-full rounded-xl overflow-hidden bg-white" />
                  <p className="text-[11px] text-fg-muted">
                    {t('Pagá con tarjeta o escaneá el QR que aparece en el formulario de arriba con la app de tu banco. Al terminar, esta página se actualiza sola. ¿No cargó? Usá la transferencia SIPAP de abajo.', 'Pague com cartão ou escaneie o QR do formulário acima com o app do seu banco. Ao terminar, esta página se atualiza sozinha. Não carregou? Use a transferência SIPAP abaixo.', 'Pay by card or scan the QR shown in the form above with your banking app. When done, this page updates by itself. Did not load? Use the SIPAP transfer below.')}
                  </p>
                </>
              )}
            </div>
          )}

          {/* PIX (Brasil) */}
          {order.pixPayload && (
            <div className="rounded-3xl border border-line bg-card p-6 space-y-4 shadow-xl">
              <h3 className="text-sm font-bold text-fg flex items-center gap-2">
                <QrCode className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{t('Pagar con PIX Instantáneo', 'Pagar com PIX Instantâneo', 'Pay with Instant PIX')}</span>
              </h3>
              {order.pixQrImage && (
                <div className="bg-white p-3 rounded-2xl w-fit mx-auto shadow-md">
                  <img src={order.pixQrImage} alt="QR PIX" className="w-52 h-52" />
                </div>
              )}
              <div>
                <p className="text-[11px] text-fg-muted mb-1 font-semibold">{t('Código PIX Copia y Pega:', 'Código PIX Copia e Cola:', 'PIX Copy & Paste code:')}</p>
                <code className="block text-[10px] break-all bg-panel border border-line rounded-xl p-3 text-fg-soft font-mono">
                  {order.pixPayload}
                </code>
                <div className="mt-2.5">
                  <CopyButton text={order.pixPayload} label={t('Copiar Código PIX', 'Copiar Código PIX', 'Copy PIX Code')} />
                </div>
              </div>
              <p className="text-[11px] text-fg-muted">
                {t('Clave PIX', 'Chave PIX', 'PIX key')}: <span className="font-mono text-teal-600 dark:text-teal-300 font-bold">{order.pixKey}</span>. {t('Acreditación automática en 5 segundos.', 'Crédito automático em 5 segundos.', 'Automatic crediting within 5 seconds.')}
              </p>
            </div>
          )}

          {/* Alias / transfer (Paraguay: SIPAP/Tigo · USA: PayPal/Zelle) */}
          {order.aliasInfo && (
            <div className="rounded-3xl border border-line bg-card p-6 space-y-3 shadow-xl">
              <h3 className="text-sm font-bold text-fg flex items-center gap-2">
                <Landmark className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                <span>{order.currency === 'USD' ? 'PayPal / Zelle' : t('Transferencia SIPAP / Tigo Money', 'Transferência SIPAP / Tigo Money', 'SIPAP / Tigo Money transfer')}</span>
              </h3>
              <pre className="text-xs whitespace-pre-wrap bg-panel border border-line rounded-xl p-3.5 text-fg-soft font-mono leading-relaxed">
                {order.aliasInfo}
              </pre>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <CopyButton text={order.aliasInfo} label={order.currency === 'USD' ? t('Copiar datos', 'Copiar dados', 'Copy details') : t('Copiar Datos SIPAP', 'Copiar Dados SIPAP', 'Copy SIPAP details')} />
                <span className="text-[11px] text-fg-muted">
                  {order.currency === 'USD'
                    ? t('Enviá el comprobante por WhatsApp para confirmación manual.', 'Envie o comprovante pelo WhatsApp para confirmação manual.', 'Send your receipt via WhatsApp for manual confirmation.')
                    : t('Envía el comprobante por WhatsApp para confirmación manual si no usas Bancard.', 'Envie o comprovante pelo WhatsApp para confirmação manual se não usar a Bancard.', 'Send the receipt via WhatsApp for manual confirmation if you do not use Bancard.')}
                </span>
              </div>
            </div>
          )}

          <p className="text-center text-[11px] text-fg-muted flex items-center justify-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-teal-600 dark:text-teal-400" />
            <span>{t('Esperando confirmación automática del pago…', 'Aguardando confirmação automática do pagamento…', 'Waiting for automatic payment confirmation…')}</span>
          </p>

          {import.meta.env.DEV && (
            <button
              onClick={async () => {
                await api.post(`/payments/${encodeURIComponent(order.referenceCode)}/dev-confirm`, {}).catch(() => {});
                fetchOrder();
              }}
              className="w-full py-2.5 rounded-xl border border-dashed border-teal-500/40 bg-teal-500/10 text-teal-600 dark:text-teal-300 text-xs font-semibold hover:bg-teal-500/20 transition-colors"
            >
              🧪 {t('Simular confirmación de pago (Solo Desarrollo)', 'Simular confirmação de pagamento (Só Desenvolvimento)', 'Simulate payment confirmation (Development only)')}
            </button>
          )}
        </>
      )}

      <p className="text-center text-[11px] text-fg-muted flex items-center justify-center gap-1.5">
        <ShieldCheck className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
        <span>{t('Pago procesado con cifrado seguro', 'Pagamento processado com criptografia segura', 'Payment processed with secure encryption')} · Doorway Cortex Bio-Pass</span>
      </p>
    </div>
  );
};
