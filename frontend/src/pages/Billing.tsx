/**
 * WMS Kiwkiw - Faturamento (reescrito em 31/08/2026)
 * Fechamento mensal por (seller x mês). Só admin.
 *
 * A fatura exibida é sempre o último estado salvo no servidor (cálculo no
 * backend, módulo único). Edições ficam locais até "Salvar rascunho", que
 * persiste e recarrega — evita duplicar a matemática no navegador.
 */

import { Fragment, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from 'react-query';
import toast from 'react-hot-toast';
import {
  DollarSign, Save, Download, Lock, Unlock, ArrowLeftRight, List as ListIcon,
  Plus, X, Settings2, ChevronDown,
} from 'lucide-react';
import { billingApi, cadastrosApi, scanningApi, BillingBoxPrice, CANONICAL_BOXES } from '../api';
import { todayBrasiliaStr } from '../timezone';
import FaixaPedidosEditor from '../components/FaixaPedidosEditor';
import FulfillmentLoader from '../components/FulfillmentLoader';
import { useDelayedLoading } from '../hooks/useDelayedLoading';

const brl = (n: number | null | undefined) =>
  'R$ ' + (Number(n ?? 0)).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Celular = largura < 768px (mesmo corte do `md:` do Tailwind). No desktop nada muda.
function useIsMobile() {
  const q = '(max-width: 767px)';
  const [m, setM] = useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const h = () => setM(mq.matches);
    h();
    mq.addEventListener('change', h);
    return () => mq.removeEventListener('change', h);
  }, []);
  return m;
}

const PARAM_KEYS = [
  'preco_unitario', 'min_pedidos', 'valor_minimo_b2c', 'franquia_recebimentos', 'valor_recebimento',
  'franquia_skus', 'valor_sku_adicional',
  'manuseio_b2b', 'valor_caixa_b2b',
  'adic_produto_b2b', 'franquia_produtos_b2b',
  'limite_itens_b2b', 'tipos_caixa_inclusos', 'cota_caixas_mes', 'franquia_m3',
  'preco_m3', 'seguro_incluso', 'aliquota_seguro', 'armazenagem_inclusa',
  'usar_faixas_pedidos', 'faixas_pedidos',
] as const;

type Draft = {
  params: Record<string, any>;
  cubagem_m3: number;
  valor_segurado: number;
  inicio_contrato: string;   // 'YYYY-MM' ou '' — metadado do aviso de reajuste
  adjustments: { descricao: string; obs: string; sign: number; valor: number;
                 repetir?: boolean; repeat_key?: string | null }[];
  overrides: Record<number, { channel_override: string | null; b2b_adicional: number | null; note: string | null }>;
};

// ⚠️ TEMPORARIAMENTE false (04/09/2026, a pedido do dono) — ver o comentário
// junto do early-return do portão, mais abaixo, pro contexto completo.
const ACCESS_GATE_ENABLED = true;

const isAccessError = (e: any) => e?.response?.data?.detail === 'acesso_financeiro_requerido';

// ── Acesso Protegido ao Financeiro (02/09/2026) ─────────────────────────────
// Tela-portão que substitui TODO o conteúdo enquanto a janela de 4h não está
// liberada. Sem acesso liberado, o resto de BillingPage nem chega a renderizar.
function useCountdownLabel(targetIso: string | null | undefined, onExpire: () => void) {
  const [label, setLabel] = useState('');
  useEffect(() => {
    if (!targetIso) { setLabel(''); return; }
    let expired = false;
    const tick = () => {
      const diffMs = new Date(targetIso).getTime() - Date.now();
      if (diffMs <= 0) {
        setLabel('00:00');
        if (!expired) { expired = true; onExpire(); }
        return;
      }
      const totalMin = Math.floor(diffMs / 60000);
      setLabel(`${String(Math.floor(totalMin / 60)).padStart(2, '0')}:${String(totalMin % 60).padStart(2, '0')}`);
    };
    tick();
    const id = setInterval(tick, 30000);
    return () => clearInterval(id);
  }, [targetIso]);
  return label;
}

function BillingAccessGate({ bloqueadoAte, onUnlocked }: { bloqueadoAte: string | null; onUnlocked: () => void }) {
  const [step, setStep] = useState<'idle' | 'code'>('idle');
  const [codigo, setCodigo] = useState('');
  const [busy, setBusy] = useState(false);

  const blockLabel = bloqueadoAte
    ? new Date(bloqueadoAte).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : null;

  const requestCode = async () => {
    setBusy(true);
    try {
      await billingApi.requestAccessCode();
      toast.success('Código enviado aos responsáveis');
      setStep('code');
      setCodigo('');
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || 'Erro ao pedir código');
    } finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!codigo.trim() || busy) return;
    setBusy(true);
    try {
      await billingApi.verifyAccessCode(codigo.trim());
      toast.success('Acesso liberado por 4 horas');
      onUnlocked();
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || 'Código inválido');
      setCodigo('');
    } finally { setBusy(false); }
  };

  return (
    <div className="p-6 flex items-center justify-center min-h-[60vh]">
      <div className="bg-surface border border-line rounded-2xl shadow-xl w-full max-w-sm p-6 text-center">
        <div className="mx-auto mb-3 w-12 h-12 rounded-full bg-violet-600/15 flex items-center justify-center">
          <Lock size={22} className="text-violet-400" />
        </div>
        <h1 className="text-lg font-bold text-t1">Acesso protegido ao Faturamento</h1>

        {blockLabel ? (
          <p className="text-sm text-t3 mt-3">
            Muitas tentativas. Tente de novo às <span className="font-semibold text-t1">{blockLabel}</span>.
          </p>
        ) : step === 'idle' ? (
          <>
            <p className="text-sm text-t3 mt-3">
              Confirme um código enviado por e-mail aos responsáveis para ver valores de faturamento.
            </p>
            <button onClick={requestCode} disabled={busy}
              className="mt-5 w-full py-2.5 rounded-lg bg-violet-600 text-white text-sm font-semibold disabled:opacity-50">
              {busy ? 'Enviando…' : 'Solicitar código'}
            </button>
          </>
        ) : (
          <>
            <p className="text-sm text-t3 mt-3">Código enviado aos responsáveis. Vale por 10 minutos.</p>
            <input
              type="text" inputMode="numeric" value={codigo}
              onChange={e => setCodigo(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && confirm()}
              placeholder="Código de 6 dígitos"
              autoFocus
              disabled={busy}
              className="mt-4 w-full text-center tracking-[0.3em] text-lg border border-line rounded-lg px-3 py-2.5 bg-surface-2 text-t1 disabled:opacity-60"
            />
            <div className="flex gap-2 mt-4">
              <button onClick={requestCode} disabled={busy}
                className="flex-1 py-2 rounded-lg border border-line text-t3 text-sm disabled:opacity-50">
                Reenviar
              </button>
              <button onClick={confirm} disabled={busy || !codigo.trim()}
                className="flex-1 py-2 rounded-lg bg-violet-600 text-white text-sm font-semibold disabled:opacity-50">
                Confirmar
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function draftFromPayload(p: any): Draft {
  const params: Record<string, any> = {};
  PARAM_KEYS.forEach(k => { params[k] = p.params[k]; });
  const overrides: Draft['overrides'] = {};
  // reconstrói overrides a partir das linhas (canal != auto ou adicional B2B != 0)
  [...(p.b2c_lines || []), ...(p.b2b_lines || [])].forEach((l: any) => {
    if (l.order_id == null) return;
    const channel = p.b2c_lines.includes(l) ? 'b2c' : 'b2b';
    const ov: any = {};
    if (l.auto_channel && l.auto_channel !== channel) ov.channel_override = channel;
    if (l.b2b_adicional) ov.b2b_adicional = l.b2b_adicional;   // adicional manual (B2C e B2B)
    if (l.note) ov.note = l.note;
    if (Object.keys(ov).length) overrides[l.order_id] = {
      channel_override: ov.channel_override ?? null,
      b2b_adicional: ov.b2b_adicional ?? null,
      note: ov.note ?? null,
    };
  });
  return {
    params,
    cubagem_m3: p.cubagem_m3 ?? 0,
    valor_segurado: p.valor_segurado ?? 0,
    inicio_contrato: p.inicio_contrato ?? '',
    adjustments: (p.adjustments || []).map((a: any) => ({ ...a })),
    overrides,
  };
}

export default function BillingPage() {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'seller' | 'cons' | 'receb' | 'skus'>('seller');
  const [sellerId, setSellerId] = useState<number | ''>('');
  const [refMonth, setRefMonth] = useState(() => todayBrasiliaStr().slice(0, 7));
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showCfg, setShowCfg] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  // Caixa da NF escolhida na lista (mês aberto): aparece na hora e as gravações
  // saem em fila, uma de cada vez. Os totais são recarregados uma única vez, em
  // segundo plano, quando a fila esvazia (sem trocar a tela pelo loader).
  const [boxLocal, setBoxLocal] = useState<Record<number, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const boxChain = useRef<Promise<void>>(Promise.resolve());
  const boxPending = useRef(0);
  const holdDraft = useRef(false);   // recarga em segundo plano: não apagar rascunho nem linhas abertas
  const dirtyRef = useRef(false);

  const accessQ = useQuery(['billing-access'], () => billingApi.accessStatus().then(r => r.data));
  const access = accessQ.data;
  const releaseAccess = () => qc.invalidateQueries(['billing-access']);
  const accessCountdown = useCountdownLabel(access?.ativo ? access.liberado_ate : null, releaseAccess);

  const { data: sellers = [] } = useQuery(['sellers', 'billing'], () =>
    cadastrosApi.sellers(false).then(r => r.data));

  const closingQ = useQuery(
    ['billing-closing', sellerId, refMonth],
    () => billingApi.closing(Number(sellerId), refMonth).then(r => r.data),
    { enabled: !!sellerId, keepPreviousData: false },
  );
  const payload = closingQ.data;
  const isClosed = payload?.status === 'closed';
  // O loader grande é só para carga inicial (trocar seller/mês), não para recargas
  // em segundo plano.
  const showFulfillmentLoader = useDelayedLoading(!!sellerId && closingQ.isLoading, 150);

  dirtyRef.current = dirty;

  useEffect(() => {
    if (!payload) return;
    if (holdDraft.current) {
      // recarga disparada pela troca de caixa: mantém linhas abertas e, se houver
      // parâmetros editados e não salvos, mantém o rascunho como está.
      if (!dirtyRef.current) setDraft(draftFromPayload(payload));
      return;
    }
    setDraft(draftFromPayload(payload)); setDirty(false); setExpanded({}); setBoxLocal({});
  }, [payload]);

  // Qualquer chamada de billing (não só as ações explícitas acima) pode voltar
  // 403 "acesso_financeiro_requerido" se a janela expirar no meio do uso —
  // por exemplo, o refetch automático do react-query ao focar a aba de novo.
  useEffect(() => {
    if (isAccessError(closingQ.error)) qc.invalidateQueries(['billing-access']);
  }, [closingQ.error]);

  const setParam = (k: string, v: any) => {
    setDraft(d => d ? { ...d, params: { ...d.params, [k]: v } } : d);
    setDirty(true);
  };
  const setField = (k: 'cubagem_m3' | 'valor_segurado', v: number) => {
    setDraft(d => d ? { ...d, [k]: v } : d); setDirty(true);
  };
  const setInicioContrato = (v: string) => {
    setDraft(d => d ? { ...d, inicio_contrato: v } : d); setDirty(true);
  };

  const buildBody = (d: Draft | null) => {
    if (!d) return null;
    const overrides = Object.entries(d.overrides).map(([oid, o]) => ({ order_id: Number(oid), ...o }));
    return { ...d.params, cubagem_m3: d.cubagem_m3, valor_segurado: d.valor_segurado,
      inicio_contrato: d.inicio_contrato,
      adjustments: d.adjustments, nf_overrides: overrides };
  };

  // Persiste um draft explícito (usado tanto pelo botão "Salvar rascunho" quanto
  // pelas ações que precisam de efeito imediato — troca de canal, adicional B2B).
  const persistDraft = async (d: Draft | null, okMsg: string | null) => {
    const body = buildBody(d);
    if (!body || !sellerId) return;
    setBusy(true);
    try {
      const res = await billingApi.saveClosing(Number(sellerId), refMonth, body);
      qc.setQueryData(['billing-closing', sellerId, refMonth], res.data);
      qc.invalidateQueries(['billing-consolidated']);
      qc.invalidateQueries(['billing-skus']);
      setDirty(false);
      if (okMsg) toast.success(okMsg);
      if (res.data?.repetir_aviso) toast(res.data.repetir_aviso, { icon: '⚠️', duration: 6000 });
    } catch (e: any) {
      if (isAccessError(e)) releaseAccess();
      toast.error(e?.response?.data?.detail || 'Erro ao salvar');
    } finally { setBusy(false); }
  };

  const saveDraft = (silent = false) => persistDraft(draft, silent ? null : 'Rascunho salvo');

  const doAction = async (fn: () => Promise<any>, ok: string) => {
    setBusy(true);
    try {
      const res = await fn();
      if (res?.data?.status) qc.setQueryData(['billing-closing', sellerId, refMonth], res.data);
      else qc.invalidateQueries(['billing-closing', sellerId, refMonth]);
      qc.invalidateQueries(['billing-consolidated']);
      qc.invalidateQueries(['billing-skus']);
      toast.success(ok);
      if (res?.data?.repetir_aviso) toast(res.data.repetir_aviso, { icon: '⚠️', duration: 6000 });
    } catch (e: any) {
      if (isAccessError(e)) releaseAccess();
      toast.error(e?.response?.data?.detail || 'Erro');
    } finally { setBusy(false); }
  };

  const closeMonth = async () => {
    if (dirty) await saveDraft(true);
    if (!confirm('Fechar o mês congela todos os valores. Continuar?')) return;
    await doAction(() => billingApi.closeMonth(Number(sellerId), refMonth), 'Mês fechado');
  };
  const reopen = async () => {
    if (!confirm('Reabrir volta a derivar as NFs dos dados vivos. Continuar?')) return;
    await doAction(() => billingApi.reopenMonth(Number(sellerId), refMonth), 'Mês reaberto');
  };

  // ── troca de canal / avulsos ──────────────────────────────────────────────
  const EMPTY_OV = { channel_override: null, b2b_adicional: null, note: null };

  // Troca de canal tem efeito IMEDIATO: aplica o override e já salva, para a NF
  // pular de lista na hora (não depende do botão "Salvar rascunho").
  const moveChannel = async (orderId: number, to: 'b2c' | 'b2b') => {
    if (!draft || busy) return;
    const prev = draft.overrides[orderId] || EMPTY_OV;
    const next: Draft = {
      ...draft,
      overrides: { ...draft.overrides, [orderId]: { ...prev, channel_override: to } },
    };
    setDraft(next);
    await persistDraft(next, `NF movida para ${to.toUpperCase()}`);
  };
  const setB2bAdic = async (orderId: number, v: number) => {
    if (!draft) return;
    const prev = draft.overrides[orderId] || EMPTY_OV;
    if ((prev.b2b_adicional ?? 0) === v) return;   // sem mudança, não salva à toa
    const next: Draft = {
      ...draft,
      overrides: { ...draft.overrides, [orderId]: { ...prev, b2b_adicional: v } },
    };
    setDraft(next);
    await persistDraft(next, 'Adicional B2B salvo');
  };
  const addAvulso = () => { setDraft(d => d ? { ...d, adjustments: [...d.adjustments, { descricao: '', obs: '', sign: 1, valor: 0, repetir: false, repeat_key: null }] } : d); setDirty(true); };
  const setAvulso = (i: number, patch: any) => {
    setDraft(d => d ? { ...d, adjustments: d.adjustments.map((a, j) => j === i ? { ...a, ...patch } : a) } : d);
    setDirty(true);
  };
  const rmAvulso = (i: number) => { setDraft(d => d ? { ...d, adjustments: d.adjustments.filter((_, j) => j !== i) } : d); setDirty(true); };

  // Cadastra a caixa de uma NF direto da lista (mês aberto). Grava em Order.box_used
  // via o mesmo endpoint do Scanner e recarrega o fechamento para o adicional
  // recalcular ao vivo.
  const setOrderBox = (orderId: number, box: string) => {
    const closingKey = ['billing-closing', sellerId, refMonth];
    setBoxLocal(m => ({ ...m, [orderId]: box }));   // aparece na hora, select continua livre
    boxPending.current += 1;
    holdDraft.current = true;
    setRefreshing(true);
    // Fila: as gravações saem uma de cada vez, na ordem dos cliques — PATCHs
    // concorrentes já fizeram a caixa cair na NF errada.
    boxChain.current = boxChain.current.then(async () => {
      try {
        await scanningApi.saveOrderBox(orderId, box);
        toast.success(`Caixa ${box} cadastrada na NF`);
      } catch (e: any) {
        if (isAccessError(e)) releaseAccess();
        toast.error(e?.response?.data?.detail || 'Erro ao cadastrar caixa');
        // volta ao valor do servidor para essa NF
        setBoxLocal(m => { const n = { ...m }; delete n[orderId]; return n; });
      } finally {
        boxPending.current -= 1;
      }
      if (boxPending.current > 0) return;   // ainda há gravações na fila: recarrega só no fim
      try {
        await qc.invalidateQueries(closingKey);
        qc.invalidateQueries(['billing-consolidated']);
      } finally {
        if (boxPending.current === 0) {
          setBoxLocal({});
          holdDraft.current = false;
          setRefreshing(false);
        }
      }
    });
  };

  // Portão de acesso: substitui TODO o conteúdo da tela enquanto a janela de
  // 4h não estiver liberada. Fica depois de todos os hooks (regra dos hooks),
  // mas antes do resto do JSX/lógica de faturamento.
  //
  // ⚠️ TEMPORARIAMENTE DESATIVADO (04/09/2026, a pedido do dono) — o envio de
  // e-mail (Resend) ainda estava sendo configurado e a equipe precisava usar
  // o Faturamento na hora. O backend também voltou de require_billing_access
  // pra require_admin nos mesmos 11 endpoints (ver routers/billing.py).
  // Reativar: virar ACCESS_GATE_ENABLED pra true (e reverter o backend).
  if (ACCESS_GATE_ENABLED) {
    if (accessQ.isLoading) {
      return <div className="p-6 text-sm text-t3">Carregando…</div>;
    }
    if (!access?.ativo) {
      return <BillingAccessGate bloqueadoAte={access?.bloqueado_ate ?? null} onUnlocked={releaseAccess} />;
    }
  }

  const lock = isClosed ? 'opacity-50 pointer-events-none' : '';

  return (
    <div className="p-3 md:p-6 space-y-5 pb-24 md:pb-6">
      {/* topo */}
      <div className="flex items-end justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-bold text-t1">Faturamento</h1>
          <div className="flex items-center gap-2 mt-0.5">
            <p className="text-sm text-t3">Fechamento mensal por seller</p>
            {accessCountdown && (
              <span className="flex items-center gap-1 text-xs text-t3 bg-surface-2 border border-line rounded-full px-2 py-0.5">
                <Lock size={11} /> Acesso expira em {accessCountdown}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-end gap-2 flex-wrap w-full md:w-auto">
          <div className="w-full md:w-auto">
            <label className="block text-xs text-t3 mb-1">Seller</label>
            <select value={sellerId} onChange={e => setSellerId(Number(e.target.value) || '')}
              className="w-full md:w-auto border border-line rounded-lg px-3 py-2 text-sm bg-surface-2 text-t1">
              <option value="">Selecione…</option>
              {sellers.map((s: any) => (
                <option key={s.id} value={s.id}>{s.trade_name || s.name}{s.active ? '' : ' (inativo)'}</option>
              ))}
            </select>
          </div>
          <div className="flex-1 md:flex-none">
            <label className="block text-xs text-t3 mb-1">Mês</label>
            <input type="month" value={refMonth} onChange={e => setRefMonth(e.target.value)}
              className="w-full md:w-auto border border-line rounded-lg px-3 py-2 text-sm bg-surface-2 text-t1" />
          </div>
          <button onClick={() => setShowCfg(true)} title="Tabela global de caixas"
            className="w-10 h-10 flex items-center justify-center rounded-lg border border-line text-t3 hover:text-violet-400">
            <Settings2 size={17} />
          </button>
        </div>
      </div>

      {/* abas */}
      <div className="flex gap-0.5 md:gap-1 border-b border-line">
        {(['seller', 'cons', 'receb', 'skus'] as const).map(t => (
          <button key={t} onClick={() => setTab(t)}
            className={`flex-auto md:flex-none px-1 md:px-4 py-2.5 text-xs md:text-sm font-semibold border-b-2 -mb-px ${tab === t ? 'text-violet-400 border-violet-400' : 'text-t3 border-transparent'}`}>
            {/* No celular os nomes são curtos para as 4 abas caberem na largura */}
            <span className="md:hidden">{t === 'seller' ? 'Fechamento' : t === 'cons' ? 'Consolidado' : t === 'receb' ? 'Recebimentos' : 'SKUs'}</span>
            <span className="hidden md:inline">{t === 'seller' ? 'Fechamento do seller' : t === 'cons' ? 'Consolidado do mês' : t === 'receb' ? 'Recebimentos' : 'SKUs'}</span>
          </button>
        ))}
      </div>

      {tab === 'cons' && <Consolidated refMonth={refMonth} onOpen={(sid) => { setSellerId(sid); setTab('seller'); }} />}
      {tab === 'receb' && <ReceiptsTab refMonth={refMonth} onOpen={(sid) => { setSellerId(sid); setTab('seller'); }} />}
      {tab === 'skus' && <SkusTab refMonth={refMonth} onOpen={(sid) => { setSellerId(sid); setTab('seller'); }} />}

      {tab === 'seller' && !sellerId && (
        <div className="bg-surface border border-dashed border-line rounded-xl p-12 text-center">
          <DollarSign size={40} className="text-t5 mx-auto mb-3" />
          <p className="text-t4">Selecione um seller para começar o fechamento</p>
        </div>
      )}

      {tab === 'seller' && sellerId && closingQ.isLoading && (
        <div className="relative min-h-[300px]">
          <FulfillmentLoader show={showFulfillmentLoader} title="Preparando o fechamento" />
        </div>
      )}

      {tab === 'seller' && sellerId && !closingQ.isLoading && payload && draft && (
        <div className="space-y-4">
          <div className="flex items-center gap-3 flex-wrap">
            <span className={`text-xs font-semibold px-3 py-1 rounded-full ${isClosed ? 'bg-teal-900/30 text-teal-400' : 'bg-amber-900/30 text-amber-400'}`}>
              {isClosed ? '● Fechado' : '● Em aberto'}
            </span>
            {dirty && <span className="text-xs text-amber-400">alterações não salvas</span>}
            {refreshing && <span className="text-xs text-t3">Atualizando totais…</span>}
          </div>

          {payload.reajuste_alerta && (
            <div className="rounded-xl border-2 border-red-500 bg-red-600/20 px-5 py-4 text-red-200 flex items-start gap-3">
              <span className="text-2xl leading-none">⚠️</span>
              <div>
                <div className="font-bold text-base text-red-100">REAJUSTE — {payload.seller_name}</div>
                <p className="text-sm mt-0.5">
                  Este cliente completa <b>{payload.reajuste_alerta.anos} ano(s)</b> de contrato neste mês
                  (início em {payload.reajuste_alerta.mes_inicio.slice(5, 7)}/{payload.reajuste_alerta.mes_inicio.slice(0, 4)}).
                  Revise os valores antes de fechar.
                </p>
              </div>
            </div>
          )}

          {isClosed && (
            <div className="flex items-center justify-between gap-3 bg-teal-900/20 border border-teal-700 rounded-xl px-4 py-3 text-sm text-teal-300">
              <span className="flex items-center gap-2"><Lock size={15} />
                Mês fechado{payload.closed_at ? ` em ${payload.closed_at.slice(0, 10)}` : ''}. Valores congelados.</span>
              <button onClick={reopen} disabled={busy}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-600 text-teal-300 text-sm">
                <Unlock size={14} /> Reabrir mês
              </button>
            </div>
          )}

          {/* PARÂMETROS */}
          <section className={`bg-surface rounded-xl border border-line-soft p-3 md:p-5 ${lock}`}>
            <h2 className="text-sm font-semibold text-t2 mb-1">Parâmetros de cobrança</h2>
            <p className="text-xs text-t3 mb-4">
              {isClosed
                ? `Congelados no fechamento de ${refMonth}.`
                : 'Estes valores são do seller (mesmos da aba Comercial em Sellers). Alterar aqui vale para todos os meses abertos; fechados ficam congelados.'}
            </p>
            <div className="grid gap-4 md:grid-cols-3">
              <ParamGroup title="Contrato">
                <div className="flex items-center justify-between gap-2 py-1">
                  <span className="text-xs text-t2">Mês de início do contrato</span>
                  <input type="month" value={draft.inicio_contrato || ''}
                    disabled={isClosed}
                    onChange={e => setInicioContrato(e.target.value)}
                    className="text-right border border-line rounded-md px-2 py-1 text-sm bg-surface text-t1 disabled:opacity-50" />
                </div>
                <p className="text-[11px] text-t4">
                  Aparece um aviso de reajuste sempre que o mês do Faturamento cair no aniversário do contrato.
                </p>
              </ParamGroup>
              <ParamGroup title="Pedidos B2C">
                <div className="rounded-lg border border-teal-500/40 bg-teal-500/[0.06] p-2 mb-1">
                  <div className="text-[11px] font-semibold text-t2 mb-0.5">Mínimo do plano</div>
                  <NumRow label="Pedidos mínimos / mês" v={draft.params.min_pedidos} onChange={v => setParam('min_pedidos', v)} int />
                  <NumRow label="Valor mínimo (R$)" v={draft.params.valor_minimo_b2c} onChange={v => setParam('valor_minimo_b2c', v)} />
                  <p className="text-[11px] text-t4">
                    Até o mínimo de pedidos a seller paga o valor mínimo, não importa o valor dos pedidos
                    (adicionais de caixa e manuais somam por cima). Passou do mínimo, cobra como abaixo.
                    Valor mínimo 0 = sem mínimo em R$.
                  </p>
                </div>
                <ToggleRow label="Cobrança por faixa de pedidos"
                  v={!!draft.params.usar_faixas_pedidos}
                  onChange={v => setParam('usar_faixas_pedidos', v)} />
                {draft.params.usar_faixas_pedidos ? (
                  <>
                    <p className="text-[11px] text-t4">
                      {Number(draft.params.valor_minimo_b2c) > 0
                        ? 'Passou do mínimo, o nº de NFs B2C do mês define a faixa; o R$/pedido dela vale para todas. Acima da última, todas ao preço da última.'
                        : 'O nº de NFs B2C do mês define a faixa; o R$/pedido dela vale para todas. Abaixo da 1ª faixa cobra o mínimo dela; acima da última, todas ao preço da última.'}
                    </p>
                    <FaixaPedidosEditor
                      value={draft.params.faixas_pedidos || '[]'}
                      onChange={j => setParam('faixas_pedidos', j)}
                      disabled={isClosed}
                      deInicial={Number(draft.params.valor_minimo_b2c) > 0 ? Number(draft.params.min_pedidos || 0) + 1 : undefined} />
                  </>
                ) : (
                  <>
                    <NumRow label="Preço unitário / manuseio" v={draft.params.preco_unitario} onChange={v => setParam('preco_unitario', v)} />
                  </>
                )}
              </ParamGroup>
              <ParamGroup title="Pedidos B2B">
                <NumRow label="Manuseio B2B" v={draft.params.manuseio_b2b} onChange={v => setParam('manuseio_b2b', v)} />
                <NumRow label="Valor caixa B2B" v={draft.params.valor_caixa_b2b} onChange={v => setParam('valor_caixa_b2b', v)} />
                <NumRow label="Adicional por produto B2B" v={draft.params.adic_produto_b2b} onChange={v => setParam('adic_produto_b2b', v)} />
                <NumRow label="Franquia de produtos (grátis)" v={draft.params.franquia_produtos_b2b} onChange={v => setParam('franquia_produtos_b2b', v)} int />
                <p className="text-[11px] text-t4">Adicional cobrado só a partir do produto seguinte à franquia (ex.: franquia 15 → cobra do 16º).</p>
              </ParamGroup>
              <ParamGroup title="Recebimentos de carga">
                <NumRow label="Franquia (recebimentos grátis / mês)" v={draft.params.franquia_recebimentos} onChange={v => setParam('franquia_recebimentos', v)} int />
                <NumRow label="Valor por recebimento acima da franquia (R$)" v={draft.params.valor_recebimento} onChange={v => setParam('valor_recebimento', v)} />
                <p className="text-[11px] text-t4">
                  Conta 1 por agendamento marcado como Recebido no mês. Cobra só o que passar da franquia
                  (ex.: franquia 4 → cobra do 5º). Valor 0 = sem cobrança.
                </p>
              </ParamGroup>
              <ParamGroup title="SKUs com saldo">
                <NumRow label="Franquia de SKUs (inclusos / mês)" v={draft.params.franquia_skus} onChange={v => setParam('franquia_skus', v)} int />
                <NumRow label="Valor por SKU adicional (R$)" v={draft.params.valor_sku_adicional} onChange={v => setParam('valor_sku_adicional', v)} />
                {payload.skus_aplica ? (
                  <p className="text-xs text-t2 py-1">
                    {isClosed ? 'SKUs no fechamento' : 'SKUs contados agora'}: <b>{payload.fatura.skus.qtd}</b>
                  </p>
                ) : (
                  <p className="text-xs text-amber-400 py-1">
                    {isClosed ? 'Este mês foi fechado sem a cobrança por SKU.' : 'A cobrança por SKU vale a partir de 11/2026.'}
                  </p>
                )}
                <p className="text-[11px] text-t4">
                  Conta SKUs com saldo diferente de zero (positivo ou negativo), sem os descontinuados. Cobra só o
                  que passar da franquia (ex.: franquia 500 → cobra do 501º). Vale o saldo do dia do fechamento;
                  mês aberto mostra o atual. Valor 0 = sem cobrança.
                </p>
              </ParamGroup>
              <ParamGroup title="Classificação B2C × B2B">
                <NumRow label="É B2B a partir de (itens)" v={draft.params.limite_itens_b2b} onChange={v => setParam('limite_itens_b2b', v)} int />
                <p className="text-[11px] text-t4 pt-1">0 = nenhuma NF vira B2B sozinha. Fora da regra, use o botão ⇄ na lista.</p>
              </ParamGroup>
              <ParamGroup title="Caixas inclusas">
                <div>
                  <div className="text-[11px] text-t3 mb-1">A · caixas sem adicional (grupo A)</div>
                  <div className="flex flex-wrap gap-1">
                    {CANONICAL_BOXES.map(k => {
                      const set = new Set(String(draft.params.tipos_caixa_inclusos || '').split(',').map((s: string) => s.trim()).filter(Boolean));
                      const on = set.has(k);
                      return (
                        <button key={k} type="button" disabled={isClosed}
                          onClick={() => {
                            on ? set.delete(k) : set.add(k);
                            setParam('tipos_caixa_inclusos', CANONICAL_BOXES.filter(b => set.has(b)).join(','));
                          }}
                          className={'px-1.5 py-0.5 rounded text-[11px] border ' + (on ? 'border-violet-400 text-violet-200 bg-violet-500/20' : 'border-line-soft text-t4')}>
                          {boxWithLabel(k, payload.box_labels)}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <NumRow label="B · cota de caixas / mês" v={draft.params.cota_caixas_mes} onChange={v => setParam('cota_caixas_mes', v)} int />
                <p className="text-[11px] text-t4">Só caixas fora do grupo A consomem a cota B.</p>
              </ParamGroup>
              <ParamGroup title="Seguro">
                <ToggleRow label="Cobrar seguro?" v={draft.params.seguro_incluso} onChange={v => setParam('seguro_incluso', v)} />
                <NumRow label="Valor segurado" v={draft.valor_segurado} onChange={v => setField('valor_segurado', v)} />
                <NumRow label="Alíquota (%)" v={draft.params.aliquota_seguro} onChange={v => setParam('aliquota_seguro', v)} />
              </ParamGroup>
              <ParamGroup title="Armazenagem">
                <ToggleRow label="Armazenagem inclusa? (informativo)" v={draft.params.armazenagem_inclusa} onChange={v => setParam('armazenagem_inclusa', v)} />
                <NumRow label="Franquia grátis (m³)" v={draft.params.franquia_m3} onChange={v => setParam('franquia_m3', v)} />
                <NumRow label="Preço por m³ adicional" v={draft.params.preco_m3} onChange={v => setParam('preco_m3', v)} />
                <NumRow label="Cubagem medida do mês" v={draft.cubagem_m3} onChange={v => setField('cubagem_m3', v)} />
              </ParamGroup>
            </div>
            <div className="flex items-center gap-3 mt-4 flex-wrap">
              {/* No celular o botão fica na barra fixa do rodapé (mais abaixo) */}
              <button onClick={() => saveDraft()} disabled={busy || !dirty}
                className="hidden md:flex items-center gap-1.5 px-4 py-2 rounded-lg bg-violet-600 text-white text-sm font-semibold disabled:opacity-50">
                <Save size={14} /> Salvar parâmetros
              </button>
              <span className="text-xs text-t3">Grava no cadastro do seller. Vale para todos os meses abertos.</span>
            </div>
          </section>

          {/* AVULSOS */}
          <section className={`bg-surface rounded-xl border border-line-soft p-3 md:p-5 ${lock}`}>
            <h2 className="text-sm font-semibold text-t2 mb-1">Linhas avulsas</h2>
            <p className="text-[11px] text-t4 mb-3">
              Marque <b>Repetir</b> para a linha ser copiada para o mês seguinte deste seller ao salvar ou fechar o mês.
              Para parar, desmarque ou apague a linha no mês em que ela não deve mais aparecer.
            </p>
            <div className="space-y-2">
              {draft.adjustments.map((a, i) => (
                <div key={i} className="grid grid-cols-2 md:grid-cols-[1.4fr_1.2fr_auto_110px_auto_auto] gap-2 items-center max-md:border max-md:border-line-soft max-md:rounded-xl max-md:p-2.5 max-md:bg-surface-2">
                  <input value={a.descricao} placeholder="Descrição" onChange={e => setAvulso(i, { descricao: e.target.value })}
                    className="col-span-2 md:col-span-1 border border-line rounded-lg px-2 py-2 md:py-1.5 text-sm bg-surface-2 text-t1" />
                  <input value={a.obs} placeholder="Motivo / obs." onChange={e => setAvulso(i, { obs: e.target.value })}
                    className="col-span-2 md:col-span-1 border border-line rounded-lg px-2 py-2 md:py-1.5 text-sm bg-surface-2 text-t1" />
                  <div className="flex gap-1">
                    {[1, -1].map(s => (
                      <button key={s} onClick={() => setAvulso(i, { sign: s })}
                        className={`px-2.5 py-1.5 rounded-lg border text-sm ${a.sign === s ? 'bg-violet-600 text-white border-violet-600' : 'border-line text-t3'}`}>
                        {s > 0 ? '+' : '−'}
                      </button>
                    ))}
                  </div>
                  <input type="number" step="0.01" value={a.valor} onChange={e => setAvulso(i, { valor: Number(e.target.value) })}
                    className="border border-line rounded-lg px-2 py-2 md:py-1.5 text-sm text-right bg-surface-2 text-t1" />
                  <label className="flex items-center gap-1 text-xs text-t3 cursor-pointer whitespace-nowrap"
                    title="Copia esta linha para o mês seguinte deste seller">
                    <input type="checkbox" checked={!!a.repetir}
                      onChange={e => setAvulso(i, { repetir: e.target.checked })}
                      className="w-3.5 h-3.5 accent-violet-600" />
                    Repetir
                  </label>
                  <button onClick={() => rmAvulso(i)} className="text-t4 hover:text-red-400 max-md:justify-self-end max-md:p-1"><X size={15} /></button>
                </div>
              ))}
            </div>
            <button onClick={addAvulso} className="mt-3 flex items-center gap-1.5 text-sm text-t3 hover:text-violet-400">
              <Plus size={14} /> Adicionar linha
            </button>
          </section>

          {/* FATURA FINAL */}
          <section className="bg-surface rounded-xl border border-line-soft p-3 md:p-5">
            <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
              <h2 className="text-sm font-semibold text-t2">Fatura final — {payload.seller_name} · {refMonth}</h2>
              {/* Celular: barra fixa no rodapé (Salvar parâmetros aparece quando há alteração) */}
              <div className="hidden md:flex gap-2">
                <button onClick={() => billingApi.downloadClosingPdf(Number(sellerId), refMonth)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-line text-t1 text-sm"><Download size={14} /> PDF</button>
                <button onClick={() => billingApi.downloadClosingExcel(Number(sellerId), refMonth)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-line text-t1 text-sm"><Download size={14} /> Excel</button>
                {!isClosed && (
                  <button onClick={closeMonth} disabled={busy}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600 text-white text-sm font-semibold"><Lock size={14} /> Fechar mês</button>
                )}
              </div>
            </div>
            {dirty && <p className="text-xs text-amber-400 mb-2">Salve o rascunho para atualizar os totais.</p>}
            <FaturaTable f={payload.fatura} />
            <div className="flex justify-between items-center mt-3 px-4 py-3 rounded-xl bg-t1 text-surface">
              <span className="font-semibold text-sm">TOTAL GERAL DA FATURA</span>
              <span className="font-mono font-bold text-lg">{brl(payload.fatura.total_geral)}</span>
            </div>
          </section>

          {/* LISTAS COMPLETAS (último bloco) */}
          <section className="bg-surface rounded-xl border border-line-soft p-3 md:p-5">
            <h2 className="text-sm font-semibold text-t2 mb-1">Notas fiscais de saída — {refMonth}</h2>
            <p className="text-[11px] text-t4 mb-3">Todas as NFs · qualquer status exceto cancelada · por data de importação</p>
            <div className="grid gap-4 lg:grid-cols-2">
              <NfList boxLabels={payload.box_labels} kind="b2c" lines={payload.b2c_lines} soma={payload.soma_b2c}
                expanded={expanded} setExpanded={setExpanded} locked={isClosed} saving={busy}
                boxLocal={boxLocal}
                onMove={(oid: number) => moveChannel(oid, 'b2b')} onB2bAdic={setB2bAdic} onSetBox={setOrderBox} />
              <NfList boxLabels={payload.box_labels} kind="b2b" lines={payload.b2b_lines} soma={payload.soma_b2b}
                expanded={expanded} setExpanded={setExpanded} locked={isClosed} saving={busy}
                onMove={(oid: number) => moveChannel(oid, 'b2c')} onB2bAdic={setB2bAdic} />
            </div>
          </section>
        </div>
      )}

      {/* Celular: barra de ações grudada no rodapé da área de rolagem (acima da barra inferior do app) */}
      {tab === 'seller' && sellerId && !closingQ.isLoading && payload && draft && (
        <div className="md:hidden sticky bottom-0 -mx-3 -mb-24 z-30 bg-surface border-t border-line p-2 flex gap-2 [&>button]:flex-1 [&>button]:justify-center [&>button]:py-2.5">
          {dirty && !isClosed && (
            <button onClick={() => saveDraft()} disabled={busy}
              className="flex items-center gap-1.5 px-3 rounded-lg bg-amber-500 text-black text-sm font-semibold disabled:opacity-50">
              <Save size={14} /> Salvar
            </button>
          )}
          <button onClick={() => billingApi.downloadClosingPdf(Number(sellerId), refMonth)}
            className="flex items-center gap-1.5 px-3 rounded-lg border border-line text-t1 text-sm"><Download size={14} /> PDF</button>
          <button onClick={() => billingApi.downloadClosingExcel(Number(sellerId), refMonth)}
            className="flex items-center gap-1.5 px-3 rounded-lg border border-line text-t1 text-sm"><Download size={14} /> Excel</button>
          {!isClosed && (
            <button onClick={closeMonth} disabled={busy}
              className="flex items-center gap-1.5 px-3 rounded-lg bg-violet-600 text-white text-sm font-semibold"><Lock size={14} /> Fechar</button>
          )}
        </div>
      )}

      {showCfg && <BoxPricesModal onClose={() => setShowCfg(false)} />}
    </div>
  );
}

// ── subcomponentes ─────────────────────────────────────────────────────────

function ParamGroup({ title, children }: any) {
  // Celular: o grupo abre/fecha ao tocar no título. Desktop: sempre aberto.
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const show = !isMobile || open;
  return (
    <div className="bg-surface-2 border border-line-soft rounded-xl p-3.5">
      <h3 className={`text-[11px] uppercase tracking-wide text-t3 font-semibold ${show ? 'mb-2' : ''}`}>
        {isMobile ? (
          <button type="button" onClick={() => setOpen(o => !o)}
            className="w-full flex items-center justify-between uppercase py-1">
            <span>{title}</span>
            <ChevronDown size={16} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        ) : title}
      </h3>
      {show && <div className="space-y-1.5">{children}</div>}
    </div>
  );
}
function NumRow({ label, v, onChange, int }: { label: string; v: number; onChange: (v: number) => void; int?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2 py-1">
      <span className="text-xs text-t2">{label}</span>
      <input type="number" step={int ? '1' : '0.01'} value={v ?? 0}
        onChange={e => onChange(int ? parseInt(e.target.value || '0') : Number(e.target.value))}
        className="w-28 md:w-24 text-right border border-line rounded-md px-2 py-2 md:py-1 text-sm bg-surface text-t1" />
    </div>
  );
}
function ToggleRow({ label, v, onChange }: { label: string; v: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-2 py-1">
      <span className="text-xs text-t2">{label}</span>
      <button onClick={() => onChange(!v)}
        className={`w-10 h-5 rounded-full relative transition ${v ? 'bg-violet-600' : 'bg-surface-3'}`}>
        <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition ${v ? 'left-5' : 'left-0.5'}`} />
      </button>
    </div>
  );
}

function FaturaTable({ f }: any) {
  const Row = ({ lbl, c, b, strong }: any) => (
    <div className={`grid grid-cols-[1fr_auto_auto] md:grid-cols-[1.4fr_1fr_1fr] gap-x-3 px-3 md:px-4 py-2.5 border-b border-line-soft last:border-0 max-md:text-xs ${strong ? 'font-semibold bg-surface-2' : ''}`}>
      <span className="text-t2">{lbl}</span>
      <span className="text-right font-mono text-t1 whitespace-nowrap">{c == null ? '—' : brl(c)}</span>
      <span className="text-right font-mono text-t1 whitespace-nowrap min-w-[4.5rem]">{b == null ? '—' : brl(b)}</span>
    </div>
  );
  return (
    <div className="border border-line-soft rounded-xl overflow-hidden">
      <div className="grid grid-cols-[1fr_auto_auto] md:grid-cols-[1.4fr_1fr_1fr] gap-x-3 px-3 md:px-4 py-2 bg-surface-2 text-[11px] uppercase tracking-wide text-t4 font-semibold">
        <span>Componente</span><span className="text-right">B2C</span><span className="text-right">B2B</span>
      </div>
      <Row lbl="Mínimo mensal" c={f.b2c_min} b={f.b2b_min} />
      <Row lbl="Seguro" c={f.seguro} b={null} />
      <Row lbl="Armazenagem" c={f.armazenagem} b={null} />
      <Row lbl="Linhas avulsas" c={f.avulsos} b={null} />
      <Row lbl="Subtotal" c={f.subtotal_b2c} b={f.subtotal_b2b} strong />
      {f.recebimentos && f.recebimentos.adicional > 0 && (
        <Row lbl={`Recebimentos de carga (${f.recebimentos.qtd} no mês, franquia ${f.recebimentos.franquia}) — fora dos subtotais`}
          c={f.recebimentos.adicional} b={null} />
      )}
      {f.skus && f.skus.adicional > 0 && (
        <Row lbl={`SKUs adicionais (${f.skus.qtd} SKUs, franquia ${f.skus.franquia}) — fora dos subtotais`}
          c={f.skus.adicional} b={null} />
      )}
      {f.faixa_aplicada && (
        <div className="px-4 py-2 text-[11px] text-t3 bg-surface-2">
          Faixa aplicada: {f.faixa_aplicada.de}–{f.faixa_aplicada.ate} pedidos × {brl(f.faixa_aplicada.preco)}
          {' · '}{f.faixa_aplicada.n_b2c} NFs B2C (cobradas {f.faixa_aplicada.qtd_cobrada})
        </div>
      )}
      {f.minimo_aplicado && (
        <div className="px-4 py-2 text-[11px] text-teal-300 bg-teal-900/15">
          Mínimo do plano: {f.minimo_aplicado.n_b2c} NFs B2C (até {f.minimo_aplicado.pedidos} pedidos) → cobra-se o
          valor mínimo de {brl(f.minimo_aplicado.valor)} mais os adicionais por NF.
        </div>
      )}
      {f.min_atingiu_piso && (
        <div className="px-4 py-2 text-[11px] text-amber-400 bg-amber-900/15">
          Mínimo B2C: soma real {brl(f.soma_real_b2c)} &lt; piso {brl(f.floor_b2c)} → cobra-se o maior.
        </div>
      )}
    </div>
  );
}

/** Caixa própria renomeada pelo seller: "Própria M (Apelido)". Aceita "3, Própria M". */
const boxWithLabel = (txt: string, labels?: Record<string, string>): string =>
  txt.split(',').map(p => { const k = p.trim(); return labels?.[k] ? `${k} (${labels[k]})` : k; }).join(', ');

function NfList({ kind, lines, soma, expanded, setExpanded, locked, saving, onMove, onB2bAdic, onSetBox, boxLocal, boxLabels }: any) {
  const b2c = kind === 'b2c';
  return (
    <div className="border border-line-soft rounded-xl overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 bg-surface-2">
        <span className="text-sm font-semibold text-t2">
          <span className={`text-[10px] px-1.5 py-0.5 rounded ${b2c ? 'bg-violet-900/40 text-violet-300' : 'bg-teal-900/40 text-teal-300'}`}>
            {b2c ? 'B2C' : 'B2B'}</span> &nbsp;{lines.length} NFs
        </span>
        <span className="text-[11px] text-t4">{b2c ? 'manuseio + adic. caixa + adic.' : 'manus. + caixa + ad.prod + adic.'}</span>
      </div>
      {/* Celular: um cartão por NF (mesmas funções da tabela) */}
      <div className="md:hidden divide-y divide-line-soft">
        {lines.map((l: any, i: number) => {
          const oid = l.order_id;
          const effBox: string = (oid != null && boxLocal?.[oid]) || l.box || '';
          const yellow = b2c && (boxLocal?.[oid] ? false : l.sem_caixa);
          return (
            <div key={oid ?? `card-${i}`} className={`p-3 space-y-2 ${yellow ? 'bg-amber-900/15' : ''}`}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-mono text-sm text-t1">NF {l.nf_number}</div>
                  <div className="text-[11px] text-t4">
                    {l.order_date ? l.order_date.slice(8, 10) + '/' + l.order_date.slice(5, 7) : '—'} · {l.itens ?? '—'} itens
                    {!b2c && <> · caixa {brl(l.valor_caixa_b2b || 0)} · ad.prod {brl(l.adic_produto || 0)}</>}
                    {b2c && <> · adic. caixa {brl(l.adic_caixa)}</>}
                  </div>
                </div>
                <div className="font-mono font-semibold text-sm text-t1">{brl(l.total)}</div>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {b2c && (
                  !locked && oid != null && (l.boxes?.length ?? 0) <= 1 ? (
                    <select
                      value={effBox}
                      disabled={saving}
                      onChange={e => e.target.value && onSetBox && onSetBox(oid, e.target.value)}
                      className={'border rounded-lg px-2 py-2 text-sm bg-surface outline-none disabled:opacity-40 '
                        + (effBox ? 'border-line text-t1' : 'border-amber-500/60 text-amber-300')}
                    >
                      <option value="" disabled>Caixa —</option>
                      {effBox && !(CANONICAL_BOXES as readonly string[]).includes(effBox) && <option value={effBox}>{effBox} (antigo)</option>}
                      {CANONICAL_BOXES.map(k => <option key={k} value={k}>{boxWithLabel(k, boxLabels)}</option>)}
                    </select>
                  ) : <span className="text-xs text-t3" title={(l.boxes?.length ?? 0) > 1 ? 'NF com várias caixas — altere pelo Scanner' : undefined}>Caixa {l.box ? boxWithLabel(l.box, boxLabels) : '—'}</span>
                )}
                <label className="flex items-center gap-1.5 text-xs text-t3">
                  Adic.
                  <input key={`m-adic-${oid}-${l.b2b_adicional ?? 0}`} type="number" step="0.01"
                    disabled={locked} defaultValue={l.b2b_adicional ?? 0}
                    onBlur={e => onB2bAdic && oid != null && onB2bAdic(oid, Number(e.target.value))}
                    className="w-20 text-right border border-line rounded-lg px-2 py-2 text-sm bg-surface text-t1 disabled:opacity-50" />
                </label>
                <div className="ml-auto flex items-center gap-1">
                  <button onClick={() => oid != null && setExpanded((x: any) => ({ ...x, [oid]: !x[oid] }))}
                    className="p-2 rounded-lg border border-line text-t3"><ListIcon size={15} /></button>
                  {!locked && oid != null && (
                    <button onClick={() => onMove(oid)} title={b2c ? 'Mover para B2B' : 'Mover para B2C'}
                      className="p-2 rounded-lg border border-line text-t3"><ArrowLeftRight size={15} /></button>
                  )}
                </div>
              </div>
              {oid != null && expanded[oid] && l.items && (
                <div className="bg-surface-2 rounded-lg px-2.5 py-2">
                  <div className="text-[11px] text-t4 mb-1">{l.items.length} SKU(s)</div>
                  {l.items.map((it: any, j: number) => (
                    <div key={`${it.sku}-${j}`} className="flex justify-between gap-2 font-mono text-[11px] text-t3">
                      <span className="break-all">{it.sku} — {it.name}</span><span className="shrink-0">× {it.quantity}</span>
                    </div>
                  ))}
                  {l.note && <div className="text-[11px] text-t4 italic mt-1">{l.note}</div>}
                </div>
              )}
            </div>
          );
        })}
        <div className="flex justify-between px-3 py-2.5 font-semibold text-sm text-t2">
          <span>Soma {b2c ? 'B2C' : 'B2B'}</span>
          <span className="font-mono text-t1">{brl(soma)}</span>
        </div>
      </div>
      <div className="overflow-x-auto hidden md:block">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-[10px] uppercase text-t4">
              <th className="text-left px-2 py-1.5">Data</th>
              <th className="text-left px-2 py-1.5">NF</th>
              <th className="text-right px-2 py-1.5">Itens</th>
              {b2c ? (
                <>
                  <th className="text-right px-2 py-1.5">Cx</th>
                  <th className="text-right px-2 py-1.5">Adic. caixa</th>
                </>
              ) : (
                <>
                  <th className="text-right px-2 py-1.5">Cx B2B</th>
                  <th className="text-right px-2 py-1.5">Ad.prod</th>
                </>
              )}
              <th className="text-right px-2 py-1.5">Adic.</th>
              <th className="text-right px-2 py-1.5">Total</th>
              <th className="px-2 py-1.5"></th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l: any, i: number) => {
              const oid = l.order_id;
              const effBox: string = (oid != null && boxLocal?.[oid]) || l.box || '';
              const yellow = b2c && (boxLocal?.[oid] ? false : l.sem_caixa);
              return (
                <Fragment key={oid ?? `row-${i}`}>
                  <tr className={`border-t border-line-soft ${yellow ? 'bg-amber-900/15' : ''}`}>
                    <td className="px-2 py-1.5">{l.order_date ? l.order_date.slice(8, 10) + '/' + l.order_date.slice(5, 7) : '—'}</td>
                    <td className="px-2 py-1.5 font-mono">{l.nf_number}</td>
                    <td className="px-2 py-1.5 text-right">{l.itens ?? '—'}</td>
                    {b2c ? (
                      <>
                        <td className="px-2 py-1.5 text-right">
                          {!locked && oid != null && (l.boxes?.length ?? 0) <= 1 ? (
                            <select
                              value={effBox}
                              disabled={saving}
                              onChange={e => e.target.value && onSetBox && onSetBox(oid, e.target.value)}
                              className={'border rounded px-1 py-0.5 text-[11px] bg-surface outline-none disabled:opacity-40 '
                                + (effBox ? 'border-line text-t1' : 'border-amber-500/60 text-amber-300')}
                            >
                              <option value="" disabled>—</option>
                              {effBox && !(CANONICAL_BOXES as readonly string[]).includes(effBox) && <option value={effBox}>{effBox} (antigo)</option>}
                              {CANONICAL_BOXES.map(k => <option key={k} value={k}>{boxWithLabel(k, boxLabels)}</option>)}
                            </select>
                          ) : (
                            <span title={(l.boxes?.length ?? 0) > 1 ? 'NF com várias caixas — altere pelo Scanner' : undefined}>{l.box ? boxWithLabel(l.box, boxLabels) : '—'}</span>
                          )}
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono">{brl(l.adic_caixa)}</td>
                      </>
                    ) : (
                      <>
                        <td className="px-2 py-1.5 text-right font-mono">{brl(l.valor_caixa_b2b || 0)}</td>
                        <td className="px-2 py-1.5 text-right font-mono">{brl(l.adic_produto || 0)}</td>
                      </>
                    )}
                    <td className="px-2 py-1.5 text-right font-mono">
                      <input key={`adic-${oid}-${l.b2b_adicional ?? 0}`} type="number" step="0.01"
                        disabled={locked} defaultValue={l.b2b_adicional ?? 0}
                        onBlur={e => onB2bAdic && oid != null && onB2bAdic(oid, Number(e.target.value))}
                        className="w-16 text-right border border-line rounded px-1 py-0.5 bg-surface text-t1 disabled:opacity-50" />
                    </td>
                    <td className="px-2 py-1.5 text-right font-mono">{brl(l.total)}</td>
                    <td className="px-2 py-1.5 text-right whitespace-nowrap">
                      <button onClick={() => oid != null && setExpanded((x: any) => ({ ...x, [oid]: !x[oid] }))}
                        className="text-t4 hover:text-violet-400 mr-1"><ListIcon size={13} /></button>
                      {!locked && oid != null && (
                        <button onClick={() => onMove(oid)} title={b2c ? 'Mover para B2B' : 'Mover para B2C'}
                          className="text-t4 hover:text-teal-400"><ArrowLeftRight size={13} /></button>
                      )}
                    </td>
                  </tr>
                  {oid != null && expanded[oid] && l.items && (
                    <tr className="bg-surface-2">
                      <td colSpan={8} className="px-3 py-2">
                        <div className="text-[11px] text-t4 mb-1">NF {l.nf_number} · {l.items.length} SKU(s)</div>
                        {l.items.map((it: any, j: number) => (
                          <div key={`${it.sku}-${j}`} className="flex justify-between font-mono text-[11px] text-t3">
                            <span>{it.sku} — {it.name}</span><span>× {it.quantity}</span>
                          </div>
                        ))}
                        {l.note && <div className="text-[11px] text-t4 italic mt-1">{l.note}</div>}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="border-t border-line font-semibold">
              <td colSpan={6} className="px-2 py-2 text-t2">Soma {b2c ? 'B2C' : 'B2B'}</td>
              <td className="px-2 py-2 text-right font-mono text-t1">{brl(soma)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

function Consolidated({ refMonth, onOpen }: { refMonth: string; onOpen: (sid: number) => void }) {
  const qc = useQueryClient();
  const queryKey = ['billing-consolidated', refMonth];
  const { data, isLoading } = useQuery(queryKey, () =>
    billingApi.consolidated(refMonth).then(r => r.data));
  const rows = data?.rows || [];
  const showFulfillmentLoader = useDelayedLoading(isLoading, 150);
  const [payFilter, setPayFilter] = useState<'all' | 'pending' | 'paid'>('all');
  const [mobOpen, setMobOpen] = useState<Record<number, boolean>>({});

  // Anotação manual "Foi pago?": atualiza na hora e desfaz se o servidor recusar.
  const patchRow = (sellerId: number, patch: any) =>
    qc.setQueryData(queryKey, (old: any) => old
      ? { ...old, rows: old.rows.map((r: any) => r.seller_id === sellerId ? { ...r, ...patch } : r) }
      : old);
  const togglePaid = async (r: any, paid: boolean) => {
    const before = { paid: r.paid, paid_at: r.paid_at, paid_by: r.paid_by };
    patchRow(r.seller_id, { paid });
    try {
      const res = await billingApi.setPaid(refMonth, r.seller_id, paid);
      patchRow(r.seller_id, res.data);
    } catch (e: any) {
      patchRow(r.seller_id, before);
      toast.error(e?.response?.data?.detail || 'Erro ao salvar pagamento');
    }
  };

  // Totais do MÊS INTEIRO (não dependem do filtro).
  const totalPago = rows.filter((r: any) => r.paid).reduce((s: number, r: any) => s + (r.total || 0), 0);
  const nPago = rows.filter((r: any) => r.paid).length;

  // rows já vem do backend agrupado (unidade A–Z, seller A–Z dentro).
  const visibleRows = rows.filter((r: any) =>
    payFilter === 'all' ? true : payFilter === 'paid' ? r.paid : !r.paid);
  const groups: { unit: string; rows: any[] }[] = [];
  for (const r of visibleRows) {
    const label = r.unit_name || 'Sem unidade';
    const last = groups[groups.length - 1];
    if (last && last.unit === label) last.rows.push(r);
    else groups.push({ unit: label, rows: [r] });
  }
  const grandTotal = rows.reduce((s: number, r: any) => s + (r.total || 0), 0);

  return (
    <div className="bg-surface rounded-xl border border-line-soft p-3 md:p-5">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <h2 className="text-sm font-semibold text-t2">Consolidado — {refMonth}</h2>
        <div className="flex gap-2 items-center flex-wrap">
          <div className="flex gap-1">
            {([['all', 'Todos'], ['pending', 'Só pendentes'], ['paid', 'Só pagos']] as const).map(([k, lbl]) => (
              <button key={k} onClick={() => setPayFilter(k)}
                className={`px-3 py-1.5 rounded-lg border text-sm ${payFilter === k ? 'bg-violet-600 text-white border-violet-600' : 'border-line text-t3'}`}>
                {lbl}
              </button>
            ))}
          </div>
          <button onClick={() => billingApi.downloadConsolidatedExcel(refMonth)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-line text-t1 text-sm"><Download size={14} /> Excel</button>
          <button onClick={() => billingApi.downloadConsolidatedZip(refMonth)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-line text-t1 text-sm"><Download size={14} /> Todos os PDFs</button>
        </div>
      </div>
      {/* Celular: um cartão por seller; toque abre o detalhe */}
      {!isLoading && (
        <div className="md:hidden space-y-4">
          {groups.map(g => {
            const sub = g.rows.reduce((s: number, r: any) => s + (r.total || 0), 0);
            return (
              <div key={g.unit} className="space-y-2">
                <div className="flex justify-between text-[11px] font-semibold uppercase tracking-wide text-violet-300">
                  <span>{g.unit}</span><span className="font-mono normal-case text-t2">{brl(sub)}</span>
                </div>
                {g.rows.map((r: any) => {
                  const open = !!mobOpen[r.seller_id];
                  return (
                    <div key={r.seller_id}
                      className={`rounded-xl border p-3 ${r.paid ? 'border-teal-500/40 bg-teal-500/[0.08]' : 'border-line-soft bg-surface-2'}`}>
                      <div className="flex items-start justify-between gap-2">
                        <button className="text-left flex-1 min-w-0"
                          onClick={() => setMobOpen(m => ({ ...m, [r.seller_id]: !m[r.seller_id] }))}>
                          <div className="text-sm font-semibold text-t1 truncate">{r.seller_name}{r.active ? '' : ' (inativo)'}</div>
                          <div className="text-[11px] text-t4">{r.nf_count} NFs · {r.status}</div>
                        </button>
                        <div className="text-right">
                          <div className="font-mono font-bold text-sm text-t1">{brl(r.total)}</div>
                          <label className="flex items-center justify-end gap-1.5 text-[11px] text-t3 mt-1">
                            Pago
                            <input type="checkbox" checked={!!r.paid}
                              onChange={e => togglePaid(r, e.target.checked)}
                              className="w-5 h-5 accent-violet-600" />
                          </label>
                        </div>
                      </div>
                      {open && (
                        <div className="mt-2 pt-2 border-t border-line-soft text-xs space-y-1">
                          {([['B2C', r.b2c], ['B2B', r.b2b], ['Seguro', r.seguro], ['Armazenagem', r.armazenagem], ['Avulsos', r.avulsos], ['Recebimentos', r.recebimentos], ['SKUs', r.skus]] as const).map(([k, v]) => (
                            <div key={k} className="flex justify-between text-t2">
                              <span>{k}</span><span className="font-mono">{brl(v)}</span>
                            </div>
                          ))}
                          <button onClick={() => onOpen(r.seller_id)}
                            className="mt-2 w-full py-2 rounded-lg border border-line text-sm text-t1">Abrir fechamento</button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {!!rows.length && (
            <div className="rounded-xl border border-line p-3 space-y-1 text-sm">
              <div className="flex justify-between font-bold text-t1"><span>TOTAL GERAL</span><span className="font-mono">{brl(grandTotal)}</span></div>
              <div className="flex justify-between text-t2"><span>Pago ({nPago})</span><span className="font-mono text-teal-400">{brl(totalPago)}</span></div>
              <div className="flex justify-between text-t2"><span>A receber ({rows.length - nPago})</span><span className="font-mono text-amber-400">{brl(grandTotal - totalPago)}</span></div>
            </div>
          )}
          {!!rows.length && !visibleRows.length && <p className="py-6 text-center text-t4 text-sm">Nenhum seller neste filtro</p>}
          {!rows.length && <p className="py-6 text-center text-t4 text-sm">Nenhum seller com NF de saída neste mês</p>}
        </div>
      )}
      <div className="overflow-x-auto relative min-h-[160px] max-md:min-h-0 max-md:[&_table]:hidden">
        <FulfillmentLoader show={showFulfillmentLoader} title="Preparando o consolidado" />
        {!isLoading && (
        <table className="w-full text-[12px]">
          <thead><tr className="text-[10px] uppercase text-t4">
            <th className="text-left px-2 py-1.5">Seller</th>
            <th className="text-right px-2 py-1.5">NFs</th>
            <th className="text-right px-2 py-1.5">B2C</th>
            <th className="text-right px-2 py-1.5">B2B</th>
            <th className="text-right px-2 py-1.5">Seguro</th>
            <th className="text-right px-2 py-1.5">Armazenagem</th>
            <th className="text-right px-2 py-1.5">Avulsos</th>
            <th className="text-right px-2 py-1.5">Recebimentos</th>
            <th className="text-right px-2 py-1.5">SKUs</th>
            <th className="text-right px-2 py-1.5">Total</th>
            <th className="text-left px-2 py-1.5">Situação</th>
            <th className="text-center px-2 py-1.5">Pago?</th>
          </tr></thead>
          <tbody>
            {groups.map(g => {
              const sub = g.rows.reduce((s: number, r: any) => s + (r.total || 0), 0);
              return (
                <Fragment key={g.unit}>
                  <tr className="bg-surface-2">
                    <td colSpan={12} className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-violet-300">
                      {g.unit}
                    </td>
                  </tr>
                  {g.rows.map((r: any) => (
                    <tr key={r.seller_id}
                      className={`border-t border-line-soft hover:bg-surface-2 cursor-pointer ${r.paid ? 'bg-teal-500/[0.08] border-b border-b-teal-500/40' : ''}`}
                      onClick={() => onOpen(r.seller_id)}>
                      <td className="px-2 py-1.5 pl-4">{r.seller_name}{r.active ? '' : ' (inativo)'}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{r.nf_count}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.b2c)}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.b2b)}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.seguro)}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.armazenagem)}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.avulsos)}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.recebimentos)}</td>
                      <td className="px-2 py-1.5 text-right font-mono">{brl(r.skus)}</td>
                      <td className="px-2 py-1.5 text-right font-mono font-semibold">{brl(r.total)}</td>
                      <td className="px-2 py-1.5">{r.status}</td>
                      <td className="px-2 py-1.5 text-center" onClick={e => e.stopPropagation()}>
                        <input type="checkbox" checked={!!r.paid}
                          onChange={e => togglePaid(r, e.target.checked)}
                          title={r.paid
                            ? `Pago${r.paid_by ? ` — marcado por ${r.paid_by}` : ''}${r.paid_at ? ` em ${r.paid_at.slice(8, 10)}/${r.paid_at.slice(5, 7)}/${r.paid_at.slice(0, 4)}` : ''}`
                            : 'Marcar como pago'}
                          className="w-4 h-4 accent-violet-600 cursor-pointer" />
                      </td>
                    </tr>
                  ))}
                  <tr className="border-t border-line-soft font-semibold text-t2">
                    <td colSpan={9} className="px-2 py-1.5 text-right">Subtotal {g.unit}</td>
                    <td className="px-2 py-1.5 text-right font-mono text-t1">{brl(sub)}</td>
                    <td colSpan={2}></td>
                  </tr>
                </Fragment>
              );
            })}
            {!!rows.length && (
              <tr className="border-t-2 border-line font-bold">
                <td colSpan={9} className="px-2 py-2 text-right text-t2">TOTAL GERAL DO MÊS</td>
                <td className="px-2 py-2 text-right font-mono text-t1">{brl(grandTotal)}</td>
                <td colSpan={2}></td>
              </tr>
            )}
            {!!rows.length && (
              <>
                <tr className="text-t2">
                  <td colSpan={9} className="px-2 py-1 text-right">Pago ({nPago} sellers)</td>
                  <td className="px-2 py-1 text-right font-mono text-teal-400">{brl(totalPago)}</td>
                  <td colSpan={2}></td>
                </tr>
                <tr className="text-t2">
                  <td colSpan={9} className="px-2 py-1 text-right">A receber ({rows.length - nPago} sellers)</td>
                  <td className="px-2 py-1 text-right font-mono text-amber-400">{brl(grandTotal - totalPago)}</td>
                  <td colSpan={2}></td>
                </tr>
              </>
            )}
            {!!rows.length && !visibleRows.length && (
              <tr><td colSpan={12} className="px-2 py-6 text-center text-t4">Nenhum seller neste filtro</td></tr>
            )}
            {!rows.length && <tr><td colSpan={12} className="px-2 py-6 text-center text-t4">Nenhum seller com NF de saída neste mês</td></tr>}
          </tbody>
        </table>
        )}
      </div>
    </div>
  );
}

function BoxPricesModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const { data } = useQuery(['billing-box-prices'], () => billingApi.boxPrices().then(r => r.data));
  const [rows, setRows] = useState<BillingBoxPrice[]>([]);
  useEffect(() => { if (data) setRows(data.prices); }, [data]);
  const save = async () => {
    try {
      await billingApi.saveBoxPrices(rows);
      qc.invalidateQueries(['billing-box-prices']);
      qc.invalidateQueries(['billing-closing']);
      toast.success('Tabela salva');
      onClose();
    } catch (e: any) { toast.error(e?.response?.data?.detail || 'Erro'); }
  };
  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-surface rounded-xl border border-line max-w-md w-full max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-line-soft">
          <h2 className="font-bold text-t1">Tabela global de caixas</h2>
          <button onClick={onClose} className="text-t4"><X size={18} /></button>
        </div>
        <div className="p-5 overflow-y-auto">
          <p className="text-xs text-t3 mb-3">Adicional por caixa. Valor padrão — cada seller pode ter o próprio preço na aba "Caixas" do cadastro. Em branco = sem adicional.</p>
          {rows.map((r, i) => (
            <div key={r.box_key} className="flex items-center justify-between py-1.5 border-b border-line-soft last:border-0">
              <span className="font-semibold text-t2">{r.box_key}</span>
              <input type="number" step="0.01" value={r.price ?? ''} placeholder="—"
                onChange={e => setRows(rs => rs.map((x, j) => j === i ? { ...x, price: e.target.value === '' ? null : Number(e.target.value) } : x))}
                className="w-24 text-right border border-line rounded-md px-2 py-1 text-sm bg-surface-2 text-t1" />
            </div>
          ))}
        </div>
        <div className="flex justify-end gap-2 px-5 py-3 border-t border-line-soft">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border border-line text-t2 text-sm">Cancelar</button>
          <button onClick={save} className="px-4 py-2 rounded-lg bg-violet-600 text-white text-sm font-semibold">Salvar tabela</button>
        </div>
      </div>
    </div>
  );
}

// ── Aba "Recebimentos" (23/10/2026) ─────────────────────────────────────────
// Recebimentos de carga (Agendamento de Inbound) do mês, por seller. Mês fechado
// lê o snapshot congelado; mês aberto é ao vivo. O cálculo vem do servidor.
function ReceiptsTab({ refMonth, onOpen }: { refMonth: string; onOpen: (sid: number) => void }) {
  const { data, isLoading, error } = useQuery(['billing-receipts', refMonth], () =>
    billingApi.receipts(refMonth).then(r => r.data));
  const [openId, setOpenId] = useState<number | null>(null);
  const rows = data?.rows || [];
  const fmt = (iso: string | null) =>
    iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)} ${iso.slice(11, 16)}` : '—';

  if (isLoading) return <p className="text-sm text-t4">Carregando…</p>;
  if (error) return <p className="text-sm text-bad">Não foi possível carregar os recebimentos.</p>;
  return (
    <div className="space-y-3">
      <p className="text-xs text-t4">
        1 recebimento por agendamento marcado como Recebido no mês. Adicional = (recebimentos − franquia) × valor,
        quando positivo. Mês fechado mostra o valor congelado.
      </p>
      <div className="flex flex-wrap gap-4 text-xs text-t3">
        <span><strong className="text-t1">{data?.total_qtd ?? 0}</strong> recebimento(s)</span>
        <span>Adicional do mês: <strong className="text-t1 font-mono">{brl(data?.total_adicional ?? 0)}</strong></span>
      </div>
      {!rows.length ? (
        <div className="bg-surface border border-dashed border-line rounded-xl p-10 text-center text-t4 text-sm">
          Nenhum recebimento de carga neste mês.
        </div>
      ) : (
        <div className="border border-line rounded-xl overflow-hidden bg-surface">
          <div className="hidden md:grid grid-cols-[1.6fr_.7fr_.7fr_.9fr_.9fr_.8fr] gap-x-3 px-4 py-2 bg-surface-2 text-[10px] uppercase tracking-wide text-t4 font-semibold">
            <span>Seller</span><span className="text-right">Recebidos</span><span className="text-right">Franquia</span>
            <span className="text-right">Valor un.</span><span className="text-right">Adicional</span><span className="text-right">Mês</span>
          </div>
          {rows.map(r => (
            <div key={r.seller_id} className="border-t border-line-soft">
              <button className="w-full text-left px-4 py-2.5 hover:bg-surface-2"
                onClick={() => setOpenId(openId === r.seller_id ? null : r.seller_id)}>
                <div className="grid grid-cols-2 md:grid-cols-[1.6fr_.7fr_.7fr_.9fr_.9fr_.8fr] gap-x-3 gap-y-1 text-[13px] items-center">
                  <span className="text-t1 font-semibold col-span-2 md:col-span-1">
                    {r.seller_name}{r.active ? '' : ' (inativo)'}
                    <span className="block text-[10px] font-normal text-t4">{r.unit_name ?? 'Sem unidade'}</span>
                  </span>
                  <span className="md:text-right text-t2"><span className="md:hidden text-t4 text-[11px]">Recebidos: </span>{r.qtd}</span>
                  <span className="md:text-right text-t2"><span className="md:hidden text-t4 text-[11px]">Franquia: </span>{r.franquia}</span>
                  <span className="md:text-right font-mono text-t2"><span className="md:hidden text-t4 text-[11px]">Valor un.: </span>{brl(r.valor_unit)}</span>
                  <span className={`md:text-right font-mono font-semibold ${r.adicional > 0 ? 'text-t1' : 'text-t4'}`}>
                    <span className="md:hidden text-t4 text-[11px] font-normal">Adicional: </span>{brl(r.adicional)}
                  </span>
                  <span className="md:text-right text-[11px] text-t3">{r.status === 'closed' ? 'fechado' : 'em aberto'}</span>
                </div>
              </button>
              {openId === r.seller_id && (
                <div className="px-4 pb-3 text-xs space-y-1 bg-surface-2/40">
                  {r.items.map(it => (
                    <div key={it.id} className="flex flex-wrap gap-x-4 text-t2">
                      <span>#{it.id}</span>
                      <span>recebido em {fmt(it.received_at)}</span>
                      <span>agendado {it.scheduled_date ? it.scheduled_date.split('-').reverse().join('/') : '—'} · {it.period === 'MANHA' ? 'Manhã' : 'Tarde'}</span>
                      <span className="text-t3">NF {it.nfs.join(', ') || '—'}</span>
                    </div>
                  ))}
                  <button className="text-violet-400 font-semibold pt-1" onClick={() => onOpen(r.seller_id)}>
                    Abrir fechamento do seller →
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Aba "SKUs" (30/11/2026) ─────────────────────────────────────────────────
// SKUs com saldo e adicional do mês, por seller. Mês fechado lê o snapshot
// congelado; mês aberto usa a contagem de agora. O cálculo vem do servidor.
function SkusTab({ refMonth, onOpen }: { refMonth: string; onOpen: (sid: number) => void }) {
  const { data, isLoading, error } = useQuery(['billing-skus', refMonth], () =>
    billingApi.skus(refMonth).then(r => r.data));
  const [onlyCharged, setOnlyCharged] = useState(false);
  const rows = (data?.rows || []).filter(r => !onlyCharged || r.adicional > 0);

  if (isLoading) return <p className="text-sm text-t4">Carregando…</p>;
  if (error) return <p className="text-sm text-bad">Não foi possível carregar os SKUs.</p>;
  if (data && !data.aplica) {
    return (
      <div className="bg-surface border border-dashed border-line rounded-xl p-10 text-center text-t4 text-sm">
        A cobrança por SKU vale a partir de {data.inicio.slice(5, 7)}/{data.inicio.slice(0, 4)}.
      </div>
    );
  }
  const cols = 'md:grid-cols-[1.6fr_.7fr_.7fr_.9fr_.9fr_.8fr]';
  return (
    <div className="space-y-3">
      <p className="text-xs text-t4">
        Conta SKUs com saldo diferente de zero (positivo ou negativo), sem os descontinuados. Adicional =
        (SKUs − franquia) × valor, quando positivo. Mês aberto usa o saldo de agora; mês fechado, o congelado.
      </p>
      <div className="flex flex-wrap items-center gap-4 text-xs text-t3">
        <span><strong className="text-t1">{(data?.total_qtd ?? 0).toLocaleString('pt-BR')}</strong> SKU(s)</span>
        <span>Adicional do mês: <strong className="text-t1 font-mono">{brl(data?.total_adicional ?? 0)}</strong></span>
        <label className="flex items-center gap-1.5 cursor-pointer md:ml-auto">
          <input type="checkbox" checked={onlyCharged} onChange={e => setOnlyCharged(e.target.checked)}
            className="w-3.5 h-3.5 accent-violet-600" />
          Só com adicional
        </label>
      </div>
      {!rows.length ? (
        <div className="bg-surface border border-dashed border-line rounded-xl p-10 text-center text-t4 text-sm">
          {onlyCharged ? 'Nenhum seller com adicional de SKUs neste mês.' : 'Nenhum seller ativo.'}
        </div>
      ) : (
        <div className="border border-line rounded-xl overflow-hidden bg-surface">
          <div className={`hidden md:grid ${cols} gap-x-3 px-4 py-2 bg-surface-2 text-[10px] uppercase tracking-wide text-t4 font-semibold`}>
            <span>Seller</span><span className="text-right">SKUs</span><span className="text-right">Franquia</span>
            <span className="text-right">Valor un.</span><span className="text-right">Adicional</span><span className="text-right">Mês</span>
          </div>
          {rows.map(r => (
            <button key={r.seller_id} onClick={() => onOpen(r.seller_id)} title="Abrir fechamento do seller"
              className="block w-full text-left px-4 py-2.5 border-t border-line-soft hover:bg-surface-2">
              <div className={`grid grid-cols-2 ${cols} gap-x-3 gap-y-1 text-[13px] items-center`}>
                <span className="text-t1 font-semibold col-span-2 md:col-span-1">
                  {r.seller_name}{r.active ? '' : ' (inativo)'}
                  <span className="block text-[10px] font-normal text-t4">{r.unit_name ?? 'Sem unidade'}</span>
                </span>
                <span className="md:text-right text-t2"><span className="md:hidden text-t4 text-[11px]">SKUs: </span>{r.qtd ?? '—'}</span>
                <span className="md:text-right text-t2"><span className="md:hidden text-t4 text-[11px]">Franquia: </span>{r.qtd == null ? '—' : r.franquia}</span>
                <span className="md:text-right font-mono text-t2"><span className="md:hidden text-t4 text-[11px]">Valor un.: </span>{r.qtd == null ? '—' : brl(r.valor_unit)}</span>
                <span className={`md:text-right font-mono font-semibold ${r.adicional > 0 ? 'text-t1' : 'text-t4'}`}>
                  <span className="md:hidden text-t4 text-[11px] font-normal">Adicional: </span>{brl(r.adicional)}
                </span>
                <span className="md:text-right text-[11px] text-t3">{r.status === 'closed' ? 'fechado' : 'em aberto'}</span>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
