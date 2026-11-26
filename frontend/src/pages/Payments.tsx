import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../utils/api';
import { CreditCard, CheckCircle2, Loader2, ArrowRight, ShieldCheck, Sparkles, Check } from 'lucide-react';
import { stripAsterisks } from '../utils/textFormat';
import { useLang } from '../i18n';

type Country = 'PARAGUAY' | 'BRASIL' | 'USA';
type Plan = 'MONTHLY' | 'ANNUAL';

export const Payments: React.FC = () => {
  const navigate = useNavigate();
  const { t } = useLang();
  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [country, setCountry] = useState<Country>('PARAGUAY');
  const [plan, setPlan] = useState<Plan>('ANNUAL');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pricing, setPricing] = useState<any>(null);

  useEffect(() => {
    Promise.all([
      api.get('/auth/profile').then((r) => setUser(r.data.user)).catch(() => {}),
      api.get('/payments/methods').then((r) => setPricing(r.data)).catch(() => {}),
    ]).finally(() => setLoading(false));
  }, []);

  const generate = async () => {
    setCreating(true);
    setError(null);
    try {
      const { data } = await api.post('/payments/create-order', {
        userId: user?.id,
        plan,
        country,
      });
      navigate(`/checkout?ref=${encodeURIComponent(data.referenceCode)}`);
    } catch (err: any) {
      setError(err?.response?.data?.error || err.message || t('No se pudo generar la orden de pago.', 'Não foi possível gerar o pedido de pagamento.', 'Could not create the payment order.'));
    } finally {
      setCreating(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center">
        <Loader2 className="w-8 h-8 text-teal-600 dark:text-teal-400 animate-spin" />
      </div>
    );
  }

  // Los precios vienen de /payments/methods (editables desde el panel admin). Los textos
  // estáticos quedan solo como fallback si el endpoint falla.
  const cc = country === 'PARAGUAY' ? pricing?.paraguay : country === 'USA' ? pricing?.usa : pricing?.brasil;
  const isPY = country === 'PARAGUAY';
  const isUSA = country === 'USA';
  // Alias de Paraguay solo si el backend lo ofrece (ajuste pay.py.alias_enabled).
  const pyAlias = ((pricing?.paraguay?.methods || []) as string[])
    .map((m) => /Alias\s+(\S+)/i.exec(m)?.[1])
    .find(Boolean);
  const fb = isPY
    ? { annual: 'Gs. 150.000', monthly: 'Gs. 15.000', methods: [t('Bancard · Tarjeta de crédito / débito / QR', 'Bancard · Cartão de crédito / débito / QR', 'Bancard · Credit / debit card / QR')] }
    : isUSA
      ? { annual: 'U$ 26.00', monthly: 'U$ 2.60', methods: ['PayPal', 'Zelle'] }
      : { annual: 'R$ 150,00', monthly: 'R$ 15,00', methods: [t('Pix (QR · copia e cola)', 'Pix (QR · copia e cola)', 'Pix (QR · copy and paste)')] };
  const plans = {
    flag: isPY ? '🇵🇾' : isUSA ? '🇺🇸' : '🇧🇷',
    annual: `${cc?.plans?.annual?.formatted || fb.annual} / ${t('año', 'ano', 'year')}`,
    annualSave: t('Pagás 10 meses, usás 12', 'Pague 10 meses, use 12', 'Pay 10 months, get 12'),
    monthly: `${cc?.plans?.monthly?.formatted || fb.monthly} / ${t('mes', 'mês', 'month')}`,
    methods: (cc?.methods && cc.methods.length ? cc.methods : fb.methods) as string[],
  };

  // Los métodos llegan del backend en español: se traducen solo para mostrarlos.
  const methodLabel = (m: string) => {
    if (/^Bancard · Tarjeta de crédito \/ débito \/ QR$/.test(m)) return t(m, 'Bancard · Cartão de crédito / débito / QR', 'Bancard · Credit / debit card / QR');
    const alias = /^Transferencia al Alias\s+(\S+)$/.exec(m)?.[1];
    if (alias) return t(m, `Transferência para o Alias ${alias}`, `Transfer to Alias ${alias}`);
    if (m === 'Pix (QR · copia e cola)') return t(m, m, 'Pix (QR · copy and paste)');
    return m;
  };
  const statusLabel = (s?: string) => {
    switch (s) {
      case 'ACTIVE': return t('Activo', 'Ativo', 'Active');
      case 'PENDING_PAYMENT': return t('Pago pendiente', 'Pagamento pendente', 'Payment pending');
      case 'EXPIRED': return t('Vencido', 'Vencido', 'Expired');
      case 'CANCELLED': return t('Cancelado', 'Cancelado', 'Cancelled');
      case 'PAUSED': return t('Pausado', 'Pausado', 'Paused');
      default: return s || t('ACTIVO', 'ATIVO', 'ACTIVE');
    }
  };

  return (
    <div className="max-w-3xl space-y-5 sm:space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-fg tracking-tight flex items-center gap-3">
          <CreditCard className="w-7 h-7 sm:w-8 sm:h-8 text-teal-600 dark:text-teal-400" />
          <span>{t('Suscripción y Pagos Bio-Pass', 'Assinatura e Pagamentos Bio-Pass', 'Bio-Pass Subscription and Payments')}</span>
        </h1>
        <p className="text-xs sm:text-sm text-fg-muted mt-1">
          {t('Paraguay: Bancard (tarjeta o QR)', 'Paraguai: Bancard (cartão ou QR)', 'Paraguay: Bancard (card or QR)')}{pyAlias ? t(` o transferencia al Alias ${pyAlias}`, ` ou transferência para o Alias ${pyAlias}`, ` or transfer to Alias ${pyAlias}`) : ''}. {t('Brasil: Pix (QR). Resto de Sudamérica y EE.UU.: en dólares.', 'Brasil: Pix (QR). Resto da América do Sul e EUA: em dólares.', 'Brazil: Pix (QR). Rest of South America and the US: in dollars.')}
        </p>
      </div>

      {/* Account Status Card */}
      <div className="bg-card border border-line rounded-3xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xl">
        <div>
          <span className="text-[10px] font-black uppercase tracking-wider text-fg-muted">{t('Estado del servicio', 'Status do serviço', 'Service status')}</span>
          <div className="mt-1 flex items-center gap-2.5">
            <h2 className="text-lg sm:text-xl font-black text-fg">{stripAsterisks(user?.fullName) || t('Titular Bio-Pass', 'Titular Bio-Pass', 'Bio-Pass account holder')}</h2>
            <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-600 dark:text-emerald-300 text-xs font-bold">
              {statusLabel(user?.status)}
            </span>
          </div>
          <p className="text-xs text-fg-muted mt-1">
            {t('Tu pasaporte médico y alertas de emergencia se mantienen activos.', 'Seu passaporte médico e os alertas de emergência continuam ativos.', 'Your medical passport and emergency alerts stay active.')}
          </p>
        </div>
      </div>

      {/* Country toggle */}
      <div className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-fg-muted">
          {t('Selecciona tu país de facturación:', 'Selecione seu país de cobrança:', 'Select your billing country:')}
        </label>
        <div className="grid grid-cols-3 gap-3">
          {(['PARAGUAY', 'BRASIL', 'USA'] as Country[]).map((c) => (
            <button
              key={c}
              onClick={() => setCountry(c)}
              className={`rounded-2xl border-2 p-4 text-left transition-all ${
                country === c
                  ? 'border-teal-500 bg-teal-500/10 shadow-health-glow'
                  : 'border-line bg-card hover:border-line'
              }`}
            >
              <span className="text-2xl">{c === 'PARAGUAY' ? '🇵🇾' : c === 'USA' ? '🇺🇸' : '🇧🇷'}</span>
              <p className="mt-1 text-sm font-bold text-fg">{c === 'PARAGUAY' ? t('Paraguay', 'Paraguai', 'Paraguay') : c === 'USA' ? 'USA' : t('Brasil', 'Brasil', 'Brazil')}</p>
            </button>
          ))}
        </div>
      </div>

      {/* Plan toggle */}
      <div className="space-y-2">
        <label className="block text-xs font-bold uppercase tracking-wider text-fg-muted">
          {t('Selecciona la frecuencia:', 'Selecione a frequência:', 'Select the billing frequency:')}
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(['ANNUAL', 'MONTHLY'] as Plan[]).map((p) => (
            <button
              key={p}
              onClick={() => setPlan(p)}
              className={`rounded-2xl border-2 p-5 text-left transition-all relative ${
                plan === p
                  ? 'border-teal-500 bg-teal-500/10 shadow-health-glow'
                  : 'border-line bg-card hover:border-line'
              }`}
            >
              {p === 'ANNUAL' && (
                <span className="absolute top-3 right-3 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">
                  {plans.annualSave}
                </span>
              )}
              <p className="text-xs font-bold uppercase tracking-wider text-fg-muted">
                {p === 'ANNUAL' ? t('Plan Anual Recomendado', 'Plano Anual Recomendado', 'Recommended Annual Plan') : t('Plan Mensual', 'Plano Mensal', 'Monthly Plan')}
              </p>
              <p className="mt-1 text-xl sm:text-2xl font-black text-teal-600 dark:text-teal-300">
                {p === 'ANNUAL' ? plans.annual : plans.monthly}
              </p>
            </button>
          ))}
        </div>
      </div>

      {/* Available Payment Methods Card */}
      <div className="bg-card border border-line rounded-3xl p-5 sm:p-6 shadow-xl">
        <h3 className="text-xs sm:text-sm font-bold text-fg mb-3 flex items-center gap-2">
          <span>{plans.flag}</span>
          <span>{t('Métodos de pago aceptados', 'Formas de pagamento aceitas', 'Accepted payment methods')}</span>
        </h3>
        <ul className="space-y-2 text-xs text-fg-soft">
          {plans.methods.map((m) => (
            <li key={m} className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-teal-600 dark:text-teal-400 shrink-0" />
              <span>{methodLabel(m)}</span>
            </li>
          ))}
        </ul>
      </div>

      {error && (
        <div className="rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-500/40 text-xs text-rose-600 dark:text-rose-300 p-3.5 text-center">
          {error}
        </div>
      )}

      <button
        onClick={generate}
        disabled={creating}
        className="w-full py-4 rounded-2xl bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 disabled:opacity-50 text-white font-black text-sm sm:text-base shadow-xl shadow-teal-500/25 flex items-center justify-center gap-2 transition-all hover:scale-[1.01] active:scale-[0.98]"
      >
        {creating ? (
          <Loader2 className="w-5 h-5 animate-spin" />
        ) : (
          <>
            <span>{t('Generar Orden e Ir al Pago', 'Gerar Pedido e Ir ao Pagamento', 'Create Order and Go to Payment')}</span>
            <ArrowRight className="w-5 h-5" />
          </>
        )}
      </button>
    </div>
  );
};
