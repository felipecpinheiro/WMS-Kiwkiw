import { useState, useMemo, useEffect, useRef } from 'react';
import { useQuery } from 'react-query';
import { useNavigate } from 'react-router-dom';
import { scanningApi, cadastrosApi } from '../api';
import { format } from 'date-fns';
import { todayBrasiliaStr } from '../timezone';
import type { SessionCard } from '../api';
import {
  Package, CheckCircle2, PlayCircle, Circle,
  ChevronRight, RefreshCw, CalendarDays, Layers,
  CheckCheck, Ban, AlertTriangle, Search, X,
} from 'lucide-react';
import toast from 'react-hot-toast';
import FulfillmentLoader from '../components/FulfillmentLoader';
import { useDelayedLoading } from '../hooks/useDelayedLoading';

// ── Types ─────────────────────────────────────────────────────────────────────

interface CtxMenu {
  x: number;
  y: number;
  card: SessionCard;
}

type AdminAction = 'force_complete' | 'cancel_handling';

// ── Context Menu (admin right-click) ─────────────────────────────────────────

function CardContextMenu({
  menu,
  onAction,
  onClose,
}: {
  menu: CtxMenu;
  onAction: (action: AdminAction, card: SessionCard) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // Fecha ao clicar fora ou pressionar Esc
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const escHandler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('mousedown', handler);
    document.addEventListener('keydown', escHandler);
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('keydown', escHandler);
    };
  }, [onClose]);

  // Ajusta posição para não sair da tela
  const style: React.CSSProperties = {
    position: 'fixed',
    top: Math.min(menu.y, window.innerHeight - 120),
    left: Math.min(menu.x, window.innerWidth - 230),
    zIndex: 9999,
  };

  return (
    <div
      ref={ref}
      style={style}
      className="w-56 bg-surface-2 border border-line-strong rounded-xl shadow-2xl overflow-hidden py-1"
    >
      <div className="px-3 py-1.5 border-b border-line-soft mb-1">
        <p className="text-[10px] text-t4 uppercase tracking-wider">Admin — {menu.card.seller_name}</p>
      </div>

      <button
        onClick={() => { onAction('force_complete', menu.card); onClose(); }}
        className="w-full flex items-center gap-3 px-3 py-2.5 text-sm text-ok
          hover:bg-ok-soft transition text-left"
      >
        <CheckCheck size={15} className="flex-shrink-0" />
        <div>
          <p className="font-medium leading-tight">Finalizar sem bipagem</p>
          <p className="text-[10px] text-t4 mt-0.5">Conclui e sensibiliza estoque</p>
        </div>
      </button>

      <button
        onClick={() => { onAction('cancel_handling', menu.card); onClose(); }}
        className="w-full flex items-center gap-3 px-3 py-2.5 text-sm text-bad
          hover:bg-bad-soft transition text-left"
      >
        <Ban size={15} className="flex-shrink-0" />
        <div>
          <p className="font-medium leading-tight">Cancelar manuseio</p>
          <p className="text-[10px] text-t4 mt-0.5">Remove da fila, sem mover estoque</p>
        </div>
      </button>
    </div>
  );
}

// ── Confirm Modal ─────────────────────────────────────────────────────────────

function ConfirmAdminModal({
  action,
  card,
  onConfirm,
  onCancel,
  loading,
}: {
  action: AdminAction;
  card: SessionCard;
  onConfirm: () => void;
  onCancel: () => void;
  loading: boolean;
}) {
  const isForce = action === 'force_complete';

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
      <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-sm p-6">
        <div className={`w-11 h-11 rounded-full flex items-center justify-center mb-4
          ${isForce ? 'bg-ok-soft' : 'bg-bad-soft'}`}>
          <AlertTriangle size={22} className={isForce ? 'text-ok' : 'text-bad'} />
        </div>

        <h3 className="text-base font-semibold text-t1 mb-1">
          {isForce ? 'Finalizar sem bipagem?' : 'Cancelar manuseio?'}
        </h3>
        <p className="text-sm text-t3 mb-1">
          Seller: <span className="text-t2 font-medium">{card.seller_name}</span>
        </p>
        <p className="text-sm text-t3 mb-5">
          {card.total_orders - card.completed_orders} pedido(s) pendente(s) serão afetados.
        </p>

        <div className={`rounded-xl border px-4 py-3 mb-5 text-xs
          ${isForce
            ? 'bg-ok-soft border-ok/25 text-ok'
            : 'bg-bad-soft border-bad/25 text-bad'}`}>
          {isForce
            ? '✓ Todos os pedidos serão marcados como concluídos e o estoque será debitado automaticamente.'
            : '⚠ Os pedidos serão cancelados e removidos da fila. O estoque NÃO será movimentado.'}
        </div>

        <div className="flex gap-3">
          <button
            onClick={onCancel}
            disabled={loading}
            className="flex-1 py-2 rounded-xl border border-line text-sm text-t3
              hover:bg-surface-2 transition disabled:opacity-40"
          >
            Cancelar
          </button>
          <button
            onClick={onConfirm}
            disabled={loading}
            className={`flex-1 py-2 rounded-xl text-sm font-semibold transition disabled:opacity-40
              ${isForce
                ? 'bg-emerald-600 hover:bg-emerald-500 text-t1'
                : 'bg-red-600 hover:bg-red-500 text-t1'}`}
          >
            {loading ? 'Aguarde...' : isForce ? 'Finalizar' : 'Cancelar manuseio'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function pct(card: SessionCard) {
  if (!card.total_orders) return 0;
  return Math.round((card.completed_orders / card.total_orders) * 100);
}

/** Data do envio como dd/mm/aa. Corta o texto, sem passar por Date, para o
 *  fuso do computador não trocar o dia. */
function uploadDate(card: SessionCard) {
  const [y, m, d] = (card.created_at || card.session_date || '').slice(0, 10).split('-');
  return d ? `${d}/${m}/${y.slice(2)}` : '--/--/--';
}

function statusInfo(status: string, isEntrada = false) {
  if (isEntrada) {
    switch (status) {
      case 'completed':
        return {
          label: 'Finalizado',
          icon: <CheckCircle2 size={13} />,
          color: 'text-info',
          bg: 'bg-info-soft',
          border: 'border-info/25',
          bar: 'bg-cyan-400',
          headerBg: 'bg-info-soft border-info/25',
        };
      case 'in_progress':
        return {
          label: 'Em Processo',
          icon: <PlayCircle size={13} />,
          color: 'text-info',
          bg: 'bg-info-soft',
          border: 'border-info/25',
          bar: 'bg-sky-400',
          headerBg: 'bg-info-soft border-info/25',
        };
      default:
        return {
          label: 'A Iniciar',
          icon: <Circle size={13} />,
          color: 'text-info/70',
          bg: 'bg-info-soft',
          border: 'border-info/20',
          bar: 'bg-blue-500/40',
          headerBg: 'bg-info-soft border-info/20',
        };
    }
  }

  switch (status) {
    case 'completed':
      return {
        label: 'Finalizado',
        icon: <CheckCircle2 size={13} />,
        color: 'text-ok',
        bg: 'bg-ok-soft',
        border: 'border-ok/25',
        bar: 'bg-teal-400',
        headerBg: 'bg-ok-soft border-ok/25',
      };
    case 'in_progress':
      return {
        label: 'Em Processo',
        icon: <PlayCircle size={13} />,
        color: 'text-violet-300',
        bg: 'bg-violet-900/25',
        border: 'border-violet-500/25',
        bar: 'bg-violet-400',
        headerBg: 'bg-violet-900/30 border-violet-500/25',
      };
    default:
      return {
        label: 'A Iniciar',
        icon: <Circle size={13} />,
        color: 'text-t4',
        bg: 'bg-surface-2/50',
        border: 'border-line-soft',
        bar: 'bg-brand-soft',
        headerBg: 'bg-surface-2/60 border-line-soft',
      };
  }
}

// Situação de cada NF no card de entrada. Tokens semânticos (ok/info/warn/bad/
// brand) para ficar legível no tema claro e no escuro.
const NF_SITUATION: Record<string, { label: string; icon: string; cls: string }> = {
  done:     { label: 'Finalizada',      icon: '✓', cls: 'text-ok bg-ok-soft' },
  paused:   { label: 'Pausada',         icon: '⏸', cls: 'text-info bg-info-soft' },
  scanning: { label: 'Em conferência',  icon: '▶', cls: 'text-brand bg-brand-soft' },
  open:     { label: 'A conferir',      icon: '',  cls: 'text-warn bg-warn-soft' },
  held:     { label: 'Retida (SKU sem produto ou descontinuado)', icon: '🔒', cls: 'text-bad bg-bad-soft' },
};

// ── Session Card ──────────────────────────────────────────────────────────────

const NF_MATCH_LABEL: Record<string, string> = {
  open: 'Em aberto', scanning: 'Em bipagem', paused: 'Pausada', held: 'Retida',
  completed: 'Concluída', interrupted: 'Interrompida', cancelled: 'Cancelada', inactive: 'Inativa',
};

function HandlingCard({
  card,
  onClick,
  onCtxMenu,
  onRegister,
  onReactivateSku,
  onCancelHeld,
  onReactivateNf,
  isEntrada,
}: {
  card: SessionCard;
  onClick: () => void;
  onCtxMenu?: (e: React.MouseEvent) => void;
  onRegister?: () => void;
  onReactivateSku?: () => void;
  onCancelHeld?: () => void;
  onReactivateNf?: (orderId: number, nfNumber: string) => void;
  isEntrada?: boolean;
}) {
  const info = statusInfo(card.status, isEntrada);
  const progress = pct(card);
  const pending = card.total_orders - card.completed_orders;

  return (
    <div
      onClick={onClick}
      onContextMenu={onCtxMenu}
      className={`group relative rounded-2xl border ${info.border} ${info.bg} p-4 cursor-pointer
        hover:scale-[1.015] hover:shadow-lg transition-all duration-200 select-none`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-t1 truncate">{card.seller_name}</p>
          <div className="flex items-center gap-2 mt-1.5 flex-wrap">
            <span
              title={`Enviado em ${uploadDate(card)}`}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-violet-600 text-white text-[15px] font-extrabold"
            >
              <CalendarDays size={15} /> {uploadDate(card)}
            </span>
            {card.source_file && (
              <span className="text-[10px] text-t5 truncate max-w-[110px]" title={card.source_file}>
                {card.source_file.split(/[\\/]/).pop()}
              </span>
            )}
          </div>
          {!!card.pending_carrier_orders && (
            <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-semibold
              text-warn bg-warn-soft border border-warn/20">
              🚚 {card.pending_carrier_orders} sem transportadora
            </span>
          )}
          {/* NF com SKU sem produto cadastrado não entra no manuseio: sem
              produto não há código de barras pra bipar. Volta sozinha quando
              o produto for cadastrado (Dashboard). */}
          {!!card.missing_product_orders && (
            <span
              title="Essas NFs não podem ser bipadas porque algum SKU não tem produto cadastrado. Cadastre o produto no Dashboard e elas voltam sozinhas."
              className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-semibold
              text-bad bg-bad-soft border border-bad/20"
            >
              🔒 {card.missing_product_orders} sem produto cadastrado
            </span>
          )}
          {/* NF com SKU descontinuado (13/09/2026): tratado como se o SKU não
              existisse mais. Diferente do "sem produto", não há nada para
              cadastrar — só reverter na aba do seller em Cadastros. */}
          {!!card.discontinued_orders && (() => {
            const skus = card.discontinued_skus ?? [];
            const uniq = Array.from(new Set(skus.map(s => s.sku)));
            const shown = uniq.slice(0, 2).join(', ');
            const extra = uniq.length > 2 ? ` +${uniq.length - 2}` : '';
            const tip = skus.length
              ? 'SKU descontinuado (NF): ' + skus.map(s => `${s.sku} (NF ${s.nf_number})`).join(' · ')
              : 'Essas NFs têm SKU descontinuado e não podem ser bipadas.';
            return (
              <div className="mt-1 flex flex-col items-start gap-1">
                <span
                  title={tip}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-semibold
                  text-bad bg-bad-soft border border-bad/20"
                >
                  🚫 {card.discontinued_orders} SKU descontinuado{shown ? `: ${shown}${extra}` : ''}
                  {skus[0]?.nf_number ? ` (NF ${skus[0].nf_number})` : ''}
                </span>
                {(onReactivateSku || onCancelHeld) && (
                  <div className="flex flex-wrap gap-1">
                    {onReactivateSku && uniq.length > 0 && (
                      <button
                        onClick={(e) => { e.stopPropagation(); onReactivateSku(); }}
                        title="Volta o SKU ao normal para todo o seller e libera as NFs retidas por ele"
                        className="px-2 py-0.5 rounded-full text-[9px] font-semibold text-t1 bg-ok/80 hover:bg-ok transition"
                      >
                        ↩ Reativar SKU
                      </button>
                    )}
                    {onCancelHeld && (
                      <button
                        onClick={(e) => { e.stopPropagation(); onCancelHeld(); }}
                        title="Cancela o manuseio deste card (admin)"
                        className="px-2 py-0.5 rounded-full text-[9px] font-semibold text-bad border border-bad/40 hover:bg-bad-soft transition"
                      >
                        ✕ Cancelar manuseio
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
          {!!card.missing_product_orders && !!(card.held_skus && card.held_skus.length) && onRegister && (
            <button
              onClick={(e) => { e.stopPropagation(); onRegister(); }}
              className="mt-1 ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-semibold
                text-t1 bg-[#3DD9A4]/90 hover:bg-[#3DD9A4] transition"
            >
              + Cadastrar produto
            </button>
          )}
          {/* Conferência de entrada pausada: a NF continua EM ABERTO e já está
              contada em pending_orders — este badge só avisa que alguém parou
              no meio (contagem de marca grande leva dias). É só bipar a chave
              da NF de novo para continuar de onde parou. */}
          {!!card.paused_orders && (
            <span
              title="Conferência de entrada pausada. A NF continua em aberto: bipe a chave dela de novo para continuar de onde parou."
              className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-semibold
              text-info bg-info-soft border border-info/20"
            >
              ⏸ {card.paused_orders} conferência(s) pausada(s)
            </span>
          )}
        </div>
        <span className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold
          border flex-shrink-0 ${info.color} ${info.bg} ${info.border}`}>
          {info.icon}
          {info.label}
        </span>
      </div>

      {/* Progress bar */}
      <div className="mb-3">
        <div className="flex justify-between items-center mb-1">
          <span className="text-[10px] text-t4">Progresso</span>
          <span className={`text-xs font-bold ${info.color}`}>{progress}%</span>
        </div>
        <div className="h-1.5 bg-surface-2 rounded-full overflow-hidden">
          <div
            className={`h-full ${info.bar} rounded-full transition-all duration-500`}
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-3 gap-2 text-center mb-3">
        <div className="bg-black/20 rounded-lg py-1.5">
          <p className="text-sm font-bold text-t1">{card.total_orders}</p>
          <p className="text-[9px] text-t4">Total</p>
        </div>
        <div className="bg-black/20 rounded-lg py-1.5">
          <p className="text-sm font-bold text-ok">{card.completed_orders}</p>
          <p className="text-[9px] text-t4">Feitos</p>
        </div>
        <div className="bg-black/20 rounded-lg py-1.5">
          <p className={`text-sm font-bold ${pending > 0 ? 'text-warn' : 'text-t5'}`}>{pending}</p>
          <p className="text-[9px] text-t4">Pendente</p>
        </div>
      </div>

      {!!card.nf_matches?.length && (
        <div className="mb-3 space-y-1">
          {card.nf_matches.map(m => (
            <div key={m.order_id}
              className="flex items-center justify-between gap-2 px-2 py-1 rounded-md border border-warn/60 bg-warn/10 text-[12px]">
              <span className="font-mono font-bold text-t1">NF {m.nf_number}</span>
              {m.situation === 'inactive' ? (
                <span className="flex items-center gap-2">
                  <span className="font-semibold text-bad">NF inativada</span>
                  {onReactivateNf && (
                    <button
                      onClick={(e) => { e.stopPropagation(); onReactivateNf(m.order_id, String(m.nf_number)); }}
                      className="px-2 py-0.5 rounded-md text-[11px] font-semibold text-white bg-ok hover:opacity-90"
                    >
                      Reativar
                    </button>
                  )}
                </span>
              ) : (
                <span className="text-t2">{NF_MATCH_LABEL[m.situation] ?? m.situation}</span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* NFs do card — só entrada (04/12/2026). Só para ver: o clique segue
          abrindo a bipagem do card. */}
      {isEntrada && !!card.nfs?.length && (
        <div className="mb-3">
          <p className="text-[10px] text-t4 mb-1">NFs neste card</p>
          <div className="flex flex-wrap gap-1">
            {card.nfs.map(nf => {
              const s = NF_SITUATION[nf.situation] ?? NF_SITUATION.open;
              return (
                <span
                  key={nf.order_id}
                  title={`NF ${nf.nf_number} — ${s.label}`}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-mono font-semibold ${s.cls}`}
                >
                  {s.icon}{nf.nf_number}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* Footer CTA */}
      <div className="flex items-center justify-end pt-2 border-t border-line-soft">
        <span className={`flex items-center gap-1 text-[10px] font-medium transition
          ${card.status === 'completed'
            ? 'text-t5'
            : 'text-violet-400 group-hover:text-violet-300'}`}>
          {card.status === 'completed' ? 'Ver detalhes' : 'Abrir bipagem'}
          <ChevronRight size={11} className="group-hover:translate-x-0.5 transition-transform" />
        </span>
      </div>
    </div>
  );
}

// ── Kanban Column ─────────────────────────────────────────────────────────────

function KanbanColumn({
  title, status, cards, onCardClick, onCardCtxMenu, onCardRegister, onCardReactivateSku, onCardCancelHeld, onReactivateNf, isEntrada,
}: {
  title: string;
  status: string;
  cards: SessionCard[];
  onCardClick: (card: SessionCard) => void;
  onCardCtxMenu?: (e: React.MouseEvent, card: SessionCard) => void;
  onCardRegister?: (card: SessionCard) => void;
  onCardReactivateSku?: (card: SessionCard) => void;
  onCardCancelHeld?: (card: SessionCard) => void;
  onReactivateNf?: (orderId: number, nfNumber: string) => void;
  isEntrada?: boolean;
}) {
  const info = statusInfo(status, isEntrada);
  const totalOrders = cards.reduce((a, c) => a + c.total_orders, 0);
  const doneOrders  = cards.reduce((a, c) => a + c.completed_orders, 0);

  return (
    <div className="flex flex-col gap-3 min-w-0">
      {/* Column header */}
      <div className={`flex items-center justify-between px-3 py-2 rounded-xl border ${info.headerBg}`}>
        <div className="flex items-center gap-2">
          <span className={info.color}>{info.icon}</span>
          <span className={`text-sm font-semibold ${info.color}`}>{title}</span>
          <span className={`text-xs px-1.5 py-0.5 rounded-full bg-black/30 font-bold ${info.color}`}>
            {cards.length}
          </span>
        </div>
        {totalOrders > 0 && (
          <span className="text-[10px] text-t5 font-mono">
            {doneOrders}/{totalOrders}
          </span>
        )}
      </div>

      {/* Cards */}
      {cards.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-14 text-t5 gap-2">
          <Layers size={22} />
          <p className="text-xs">Nenhum card</p>
        </div>
      ) : (
        cards.map(c => (
          <HandlingCard
            key={c.card_id}
            card={c}
            onClick={() => onCardClick(c)}
            onCtxMenu={onCardCtxMenu ? (e) => onCardCtxMenu(e, c) : undefined}
            onRegister={onCardRegister ? () => onCardRegister(c) : undefined}
            onReactivateSku={onCardReactivateSku ? () => onCardReactivateSku(c) : undefined}
            onCancelHeld={onCardCancelHeld && c.held_only ? () => onCardCancelHeld(c) : undefined}
            onReactivateNf={onReactivateNf}
            isEntrada={isEntrada}
          />
        ))
      )}
    </div>
  );
}

// ── Modal: cadastrar produto faltante direto do card ─────────────────────────

function HeldProductModal({
  card,
  onClose,
  onRegistered,
}: {
  card: SessionCard;
  onClose: () => void;
  onRegistered: () => void;
}) {
  const skus = card.held_skus ?? [];
  const [forms, setForms] = useState<Record<string, { name: string; barcode: string }>>(
    () => Object.fromEntries(skus.map(s => [s.sku, { name: s.product_name ?? '', barcode: '' }]))
  );
  const [savingSku, setSavingSku] = useState<string | null>(null);
  const [doneSkus, setDoneSkus] = useState<Set<string>>(new Set());

  async function register(sku: string) {
    const f = forms[sku];
    if (!f?.name.trim()) {
      toast.error('Nome do produto é obrigatório');
      return;
    }
    if (!card.seller_id) return;
    setSavingSku(sku);
    try {
      await cadastrosApi.createProduct({
        seller_id: card.seller_id,
        sku,
        name: f.name.trim(),
        barcode_seller: f.barcode.trim() || undefined,
      });
      toast.success(`Produto ${sku} cadastrado`);
      const next = new Set(doneSkus); next.add(sku);
      setDoneSkus(next);
      onRegistered();
      if (next.size === skus.length) setTimeout(onClose, 400);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao cadastrar produto');
    } finally {
      setSavingSku(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-6 pb-3">
          <h3 className="text-base font-semibold text-t1 mb-1">
            Cadastrar produto — {card.seller_name}
          </h3>
          <p className="text-xs text-t3">
            Essas NFs não podem ser bipadas até o SKU ter produto cadastrado. Ao salvar,
            a NF volta sozinha para o manuseio.
          </p>
        </div>
        <div className="px-6 overflow-y-auto flex-1">
        <div className="border border-line-soft rounded-lg divide-y divide-line-soft">
          {skus.map((s) => {
            const f = forms[s.sku] ?? { name: '', barcode: '' };
            const done = doneSkus.has(s.sku);
            return (
              <div key={s.sku} className={`px-3 py-2.5 ${done ? 'opacity-40' : ''}`}>
                <p className="text-xs text-t3 mb-1.5">
                  <span className="font-mono text-t2">{s.sku}</span> · NF {s.nf_number}
                </p>
                <div className="flex flex-wrap gap-2">
                  <input
                    value={f.name}
                    disabled={done}
                    onChange={(e) => setForms(prev => ({ ...prev, [s.sku]: { ...f, name: e.target.value } }))}
                    placeholder="Nome do produto (obrigatório)"
                    className="flex-1 min-w-[180px] bg-surface-2 border border-line rounded-lg px-2 py-1.5 text-xs text-t1"
                  />
                  <input
                    value={f.barcode}
                    disabled={done}
                    onChange={(e) => setForms(prev => ({ ...prev, [s.sku]: { ...f, barcode: e.target.value } }))}
                    placeholder="Código de barras (opcional)"
                    className="w-40 bg-surface-2 border border-line rounded-lg px-2 py-1.5 text-xs text-t1"
                  />
                  <button
                    onClick={() => register(s.sku)}
                    disabled={done || savingSku === s.sku}
                    className="px-3 py-1.5 rounded-lg bg-[#3DD9A4] text-[#14122A] text-xs font-semibold disabled:opacity-50"
                  >
                    {done ? 'OK' : savingSku === s.sku ? 'Salvando…' : 'Cadastrar'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
        </div>
        <div className="flex justify-end p-6 pt-3">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-surface-2 text-t1 text-sm hover:bg-brand-soft"
          >
            Fechar
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Filtros ──────────────────────────────────────────────────────────────────

type Period = 'hoje' | 'ontem' | '7dias' | 'outro';
type SortKey = 'antigo' | 'pendentes' | 'seller';

interface Filters {
  period: Period;
  from: string;   // só usado em 'outro'
  to: string;     // só usado em 'outro'
  search: string;
  fileType: 'saida' | 'entrada';
  sort: SortKey;
}

const PERIOD_OPTIONS: { value: Period; label: string }[] = [
  { value: 'hoje',  label: 'Hoje' },
  { value: 'ontem', label: 'Ontem' },
  { value: '7dias', label: '7 dias' },
  { value: 'outro', label: 'Outro período' },
];

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'antigo',    label: 'Mais antigo primeiro' },
  { value: 'pendentes', label: 'Mais pendentes' },
  { value: 'seller',    label: 'Seller (A–Z)' },
];

/** Soma dias a uma data 'yyyy-MM-dd'. Conta só no calendário (UTC de ponta a ponta). */
function shiftDays(iso: string, days: number) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Minúsculas e sem acento, para a busca de seller. */
function normalize(text: string) {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

function defaultFilters(): Filters {
  const today = todayBrasiliaStr();
  return { period: 'hoje', from: today, to: today, search: '', fileType: 'saida', sort: 'antigo' };
}

// Os filtros ficam no sessionStorage: sobrevivem à ida e volta da bipagem e
// somem ao fechar o navegador. O período é guardado pelo NOME ("hoje"), não
// pela data, para continuar sendo hoje no dia seguinte.
function loadFilters(key: string): Filters {
  const base = defaultFilters();
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (!saved) return base;
    return {
      period: PERIOD_OPTIONS.some(o => o.value === saved.period) ? saved.period : base.period,
      from: typeof saved.from === 'string' ? saved.from : base.from,
      to: typeof saved.to === 'string' ? saved.to : base.to,
      search: typeof saved.search === 'string' ? saved.search : base.search,
      fileType: saved.fileType === 'entrada' ? 'entrada' : 'saida',
      sort: SORT_OPTIONS.some(o => o.value === saved.sort) ? saved.sort : base.sort,
    };
  } catch {
    return base;
  }
}

// ── Main Page ─────────────────────────────────────────────────────────────────

export default function HandlingPage() {
  const navigate = useNavigate();

  const userStr = localStorage.getItem('wms_user');
  const user = userStr ? JSON.parse(userStr) : null;
  const isAdmin = user?.role === 'admin';
  const isManager = user?.role === 'manager';

  const filtersKey = `wms_manuseios_filtros_${user?.id ?? 'anon'}`;
  const [filters, setFilters] = useState<Filters>(() => loadFilters(filtersKey));
  const setFilter = (patch: Partial<Filters>) => setFilters(prev => ({ ...prev, ...patch }));
  useEffect(() => {
    try { sessionStorage.setItem(filtersKey, JSON.stringify(
      // Busca por NF não é guardada (some ao sair da tela).
      /^\d{3,}$/.test(filters.search.replace(/\s/g, '')) ? { ...filters, search: '' } : filters,
    )); } catch { /* ignore */ }
  }, [filters, filtersKey]);

  const { period, search, sort, fileType: fileTypeView } = filters;
  // Recalculado a cada render: tela deixada aberta vira o dia sozinha.
  const today = todayBrasiliaStr();
  const dateFrom =
    period === 'hoje'  ? today :
    period === 'ontem' ? shiftDays(today, -1) :
    period === '7dias' ? shiftDays(today, -6) : filters.from;
  const dateTo =
    period === 'ontem' ? shiftDays(today, -1) :
    period === 'outro' ? filters.to : today;
  // Em "Hoje" o que ficou em aberto nos últimos 7 dias também aparece (no topo).
  const pendingFrom = period === 'hoje' ? shiftDays(today, -6) : undefined;

  // "Outro período" começa nas datas que estavam na tela.
  const changePeriod = (next: Period) =>
    setFilter(next === 'outro' && period !== 'outro'
      ? { period: next, from: dateFrom, to: dateTo }
      : { period: next });

  // Volta período, busca e ordenação. Saída/Entrada e unidade ficam como estão.
  const clearFilters = () =>
    setFilters(prev => ({ ...defaultFilters(), fileType: prev.fileType }));

  // Preferência de unidade ativa — compartilhada com o Dashboard via localStorage
  const unitPrefKey = `wms_active_unit_${user?.id ?? 'anon'}`;
  const [activeUnitId, setActiveUnitId] = useState<number | undefined>(() => {
    const saved = localStorage.getItem(unitPrefKey);
    return saved ? Number(saved) : (user?.unit_id ?? undefined);
  });

  const handleUnitChange = (uid: number | undefined) => {
    setActiveUnitId(uid);
    if (uid) localStorage.setItem(unitPrefKey, String(uid));
    else localStorage.removeItem(unitPrefKey);
  };

  const { data: units = [] } = useQuery('units', () =>
    import('../api').then(m => m.cadastrosApi.units().then(r => r.data))
  );

  // ── Admin: context menu + confirm modal ────────────────────────────────────
  const [ctxMenu, setCtxMenu]         = useState<CtxMenu | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ action: AdminAction; card: SessionCard } | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [heldCard, setHeldCard] = useState<SessionCard | null>(null);

  // O backend já filtra os cards pelos sellers vinculados ao usuário (operador/gerente).
  // Aqui só precisamos buscar e aplicar o filtro visual de seller.
  // Busca por NF (17/12/2026): só dígitos, 3 ou mais (ou a chave de 44).
  // Vai ao servidor com atraso; a busca por seller continua na tela.
  const searchDigits = search.replace(/\s/g, '');
  const nfMode = /^\d{3,}$/.test(searchDigits);
  const [nfTerm, setNfTerm] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setNfTerm(nfMode ? searchDigits : ''), 400);
    return () => window.clearTimeout(t);
  }, [nfMode, searchDigits]);
  // Reativar NF inativa achada pela pesquisa (18/12/2026). Só admin; usa o
  // mesmo endpoint do Reativar da bipagem (servidor só aceita NF inativa).
  const [reactivateNf, setReactivateNf] = useState<{ orderId: number; nfNumber: string } | null>(null);
  const [reactivatingNf, setReactivatingNf] = useState(false);
  const askReactivateNf = (orderId: number, nfNumber: string) => setReactivateNf({ orderId, nfNumber });

  const { data: nfCards, isFetching: nfFetching, refetch: refetchNf } = useQuery<SessionCard[]>(
    ['session-cards-nf', nfTerm, dateFrom, dateTo, pendingFrom, activeUnitId],
    () => scanningApi.sessionCards({
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
      pending_from: pendingFrom,
      unit_id: activeUnitId,
      nf: nfTerm,
    }).then(r => r.data),
    { enabled: !!nfTerm, refetchInterval: 30000 }
  );

  const { data: serverCards, isLoading, refetch } = useQuery<SessionCard[]>(
    ['session-cards', dateFrom, dateTo, pendingFrom, activeUnitId],
    () => scanningApi.sessionCards({
      date_from: dateFrom || undefined,
      date_to: dateTo || undefined,
      pending_from: pendingFrom,
      unit_id: activeUnitId,
    }).then(r => r.data),
    { refetchInterval: 30000 }
  );
  const showFulfillmentLoader = useDelayedLoading(isLoading, 150);
  // localCards permite atualizações optimistas (cancelar remove imediatamente, force-complete atualiza status)
  const [localCards, setLocalCards] = useState<SessionCard[]>([]);
  // ⚠️ A dependência é o `data` cru do react-query, que é estável entre renders.
  // Com um default `= []` na desestruturação, cada render criava um array NOVO,
  // o efeito re-disparava e o setState re-renderizava — laço infinito enquanto a
  // resposta não chegava ("Maximum update depth exceeded" no console, a cada
  // carga da tela e a cada troca de filtro).
  useEffect(() => {
    if (serverCards) setLocalCards(serverCards);
  }, [serverCards]);
  const cards = localCards;

  // Interruptor Entrada/Saída — nunca mostra os dois juntos
  const byFileType = useMemo(() =>
    cards.filter(c => (c.file_type || 'saida') === fileTypeView),
    [cards, fileTypeView]
  );

  // Busca por seller (todos os níveis; o backend já limita os cards) + ordenação.
  // Pendência de dia anterior fica sempre no topo, em qualquer ordem.
  const filtered = useMemo(() => {
    const term = normalize(search);
    const pend = (c: SessionCard) => c.total_orders - c.completed_orders;
    const when = (c: SessionCard) => c.created_at || c.session_date;
    const base = nfMode
      ? (nfTerm === searchDigits ? (nfCards ?? []) : [])
          .filter(c => !c.orphan && (c.file_type || 'saida') === fileTypeView)
      : byFileType.filter(c => !term || normalize(c.seller_name || '').includes(term));
    return base
      .sort((a, b) => {
        if (!!a.carried_over !== !!b.carried_over) return a.carried_over ? -1 : 1;
        if (sort === 'pendentes' && pend(a) !== pend(b)) return pend(b) - pend(a);
        if (sort === 'seller') {
          const bySeller = a.seller_name.localeCompare(b.seller_name, 'pt-BR');
          if (bySeller !== 0) return bySeller;
        }
        return when(a).localeCompare(when(b))
          || a.seller_name.localeCompare(b.seller_name, 'pt-BR');
      });
  }, [byFileType, search, sort, nfMode, nfTerm, searchDigits, nfCards, fileTypeView]);

  // NF cancelada/inativa sem card — aparece só num aviso.
  const nfOrphans = useMemo(() =>
    nfMode && nfTerm === searchDigits
      ? (nfCards ?? []).filter(c => c.orphan && (c.file_type || 'saida') === fileTypeView)
      : [],
    [nfMode, nfTerm, searchDigits, nfCards, fileTypeView]);

  // Group by status
  const groups = useMemo(() => ({
    pending:     filtered.filter(c => c.status === 'pending'),
    in_progress: filtered.filter(c => c.status === 'in_progress'),
    completed:   filtered.filter(c => c.status === 'completed'),
  }), [filtered]);

  // Global summary
  // Na busca por NF o topo continua somando todos os cards do período.
  const summaryCards    = nfMode ? byFileType : filtered;
  const totalOrders     = summaryCards.reduce((a, c) => a + c.total_orders, 0);
  const completedOrders = summaryCards.reduce((a, c) => a + c.completed_orders, 0);
  const globalPct       = totalOrders > 0 ? Math.round(completedOrders / totalOrders * 100) : 0;

  function handleCardClick(card: SessionCard) {
    const params = new URLSearchParams();
    if (card.seller_id) params.set('seller_id', String(card.seller_id));
    const hit = card.nf_matches?.find(m => m.situation !== 'cancelled' && m.situation !== 'inactive' && m.situation !== 'held');
    if (hit) params.set('nf_order', String(hit.order_id));
    // A busca por NF não fica guardada: ao voltar, a tela abre sem ela.
    if (nfMode) setFilter({ search: '' });
    const qs = params.toString();
    navigate(`/scan/${card.session_id}${qs ? `?${qs}` : ''}`);
  }

  function handleCardCtxMenu(e: React.MouseEvent, card: SessionCard) {
    if (!isAdmin) return;
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY, card });
  }

  // Reativa (reverte a descontinuação) os SKUs que seguram as NFs do card.
  // Mesmo endpoint da aba Descontinuados do seller; vale para o seller inteiro.
  async function handleReactivateSkus(card: SessionCard) {
    const skus = Array.from(new Set((card.discontinued_skus ?? []).map(s => s.sku)));
    if (!skus.length) return;
    if (!window.confirm(
      `Reativar ${skus.join(', ')} de ${card.seller_name}?\n\n` +
      `O SKU volta a ser vendido para TODO o seller e as NFs retidas por ele voltam ao manuseio.`
    )) return;
    try {
      for (const sku of skus) {
        await cadastrosApi.removeDiscontinuedSku(card.seller_id as number, sku);
      }
      toast.success(`SKU ${skus.join(', ')} reativado`);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao reativar SKU');
    } finally {
      refetch();
    }
  }

  function handleAdminAction(action: AdminAction, card: SessionCard) {
    setConfirmAction({ action, card });
  }

  async function executeAdminAction() {
    if (!confirmAction) return;
    const { action, card } = confirmAction;
    setActionLoading(true);
    try {
      if (action === 'force_complete') {
        const res = await scanningApi.forceComplete(card.session_id, card.seller_id);
        toast.success(res.data.message || 'Finalizado com sucesso');
        // Atualização optimista: move o card para "completed" imediatamente
        setLocalCards(prev => prev.map(c =>
          c.card_id === card.card_id
            ? { ...c, status: 'completed', completed_orders: c.total_orders, pending_orders: 0, in_progress_orders: 0 }
            : c
        ));
      } else {
        // cancel_handling → remove da tela imediatamente
        const res = await scanningApi.cancelHandling(card.session_id, card.seller_id);
        toast.success(res.data.message || 'Manuseio cancelado');
        setLocalCards(prev => prev.filter(c => c.card_id !== card.card_id));
      }
      // Refetch em background para sincronizar com o servidor
      setTimeout(() => refetch(), 1500);
    } catch (err: any) {
      const detail = err?.response?.data?.detail;
      toast.error(detail || 'Erro ao executar ação admin');
      refetch(); // reverte estado local em caso de erro
    } finally {
      setActionLoading(false);
      setConfirmAction(null);
    }
  }

  const inputCls = "border border-line rounded-lg px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t2";
  const inputStyle = { background: 'rgb(var(--surface-2))' };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 bg-violet-600/20 rounded-xl flex items-center justify-center">
            <Package size={18} className="text-violet-400" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-t1">Manuseios</h1>
            <p className="text-xs text-t4">Um card por seller por upload — acompanhe a bipagem em tempo real</p>
          </div>
        </div>
        <button onClick={() => refetch()}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-t3 border border-line rounded-lg hover:bg-surface-2 transition">
          <RefreshCw size={12} /> Atualizar
        </button>
      </div>

      {/* Filters + summary */}
      <div className="space-y-3 bg-surface rounded-xl border border-line-soft px-4 py-3">
        {/* Busca de seller + unidade */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[240px]">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-t4 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={e => setFilter({ search: e.target.value })}
              onKeyDown={e => { if (e.key === 'Escape') setFilter({ search: '' }); }}
              placeholder="Buscar seller ou NF..."
              aria-label="Buscar seller ou NF"
              autoComplete="off"
              className={`${inputCls} w-full pl-9 pr-9 py-2`}
              style={inputStyle}
            />
            {search && (
              <button
                onClick={() => setFilter({ search: '' })}
                title="Limpar busca"
                aria-label="Limpar busca"
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-t4 hover:text-bad"
              >
                <X size={14} />
              </button>
            )}
          </div>

          {/* Seletor de unidade — admin e manager */}
          {(isAdmin || isManager) && (units as any[]).length > 1 && (
            <select
              value={activeUnitId ?? ''}
              onChange={e => handleUnitChange(e.target.value ? Number(e.target.value) : undefined)}
              className={inputCls} style={inputStyle}
            >
              {(isAdmin || isManager) && <option value="">Todas as unidades</option>}
              {(units as any[]).map((u: any) => (
                <option key={u.id} value={u.id}>{u.name}</option>
              ))}
            </select>
          )}
        </div>

        {/* Período + Saída/Entrada */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <CalendarDays size={14} className="text-t4" />
            {PERIOD_OPTIONS.map(o => (
              <button
                key={o.value}
                onClick={() => changePeriod(o.value)}
                aria-pressed={period === o.value}
                className={`px-3 py-1.5 rounded-full border text-xs font-medium transition ${period === o.value
                  ? 'bg-violet-600 border-violet-600 text-white'
                  : 'border-line text-t3 hover:bg-surface-2'}`}
              >
                {o.label}
              </button>
            ))}
          </div>

          {period === 'outro' && (
            <div className="flex items-center gap-2">
              <span className="text-xs text-t4">De</span>
              <input type="date" value={filters.from} onChange={e => setFilter({ from: e.target.value })}
                className={inputCls} style={inputStyle} />
              <span className="text-xs text-t4">até</span>
              <input type="date" value={filters.to} onChange={e => setFilter({ to: e.target.value })}
                className={inputCls} style={inputStyle} />
            </div>
          )}

          {/* Interruptor Saída / Entrada */}
          <div className="flex items-center rounded-lg border border-line overflow-hidden text-xs font-medium">
            <button
              onClick={() => setFilter({ fileType: 'saida' })}
              className={`px-3 py-1.5 transition ${fileTypeView === 'saida'
                ? 'bg-violet-600 text-white'
                : 'text-t4 hover:bg-surface-2'}`}
            >
              Saída
            </button>
            <button
              onClick={() => setFilter({ fileType: 'entrada' })}
              className={`px-3 py-1.5 transition ${fileTypeView === 'entrada'
                ? 'bg-sky-600 text-white'
                : 'text-t4 hover:bg-surface-2'}`}
            >
              Entrada
            </button>
          </div>
        </div>

        {/* Ordenação + limpar + resumo */}
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-t4">
            Ordenar
            <select value={sort} onChange={e => setFilter({ sort: e.target.value as SortKey })}
              className={inputCls} style={inputStyle}>
              {SORT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <button onClick={clearFilters} className="text-xs font-medium text-violet-400 hover:underline">
            Limpar filtros
          </button>

          {/* Global pill */}
          <div className="ml-auto flex items-center gap-3 bg-black/20 rounded-xl px-4 py-2">
            <div className="text-center">
              <p className="text-base font-bold text-t1">{filtered.length}</p>
              <p className="text-[9px] text-t4">cards</p>
            </div>
            <div className="w-px h-7 bg-surface-2" />
            <div className="text-center">
              <p className="text-base font-bold text-t1">{totalOrders}</p>
              <p className="text-[9px] text-t4">pedidos</p>
            </div>
            <div className="w-px h-7 bg-surface-2" />
            <div className="text-center">
              <p className={`text-base font-bold ${globalPct === 100 ? 'text-ok' : globalPct > 0 ? 'text-violet-300' : 'text-t4'}`}>
                {globalPct}%
              </p>
              <p className="text-[9px] text-t4">concluido</p>
            </div>
          </div>
        </div>
      </div>

      {/* Kanban */}
      <div className="relative min-h-[320px]">
        <FulfillmentLoader show={showFulfillmentLoader} title="Preparando os manuseios" />
        {!isLoading && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
          <KanbanColumn title="A Iniciar"   status="pending"     cards={groups.pending}     onCardClick={handleCardClick} onCardCtxMenu={isAdmin ? handleCardCtxMenu : undefined} onCardRegister={setHeldCard} onCardReactivateSku={(isAdmin || isManager) ? handleReactivateSkus : undefined} onCardCancelHeld={isAdmin ? (c) => handleAdminAction("cancel_handling", c) : undefined} onReactivateNf={isAdmin ? askReactivateNf : undefined} isEntrada={fileTypeView === 'entrada'} />
          <KanbanColumn title="Em Processo" status="in_progress" cards={groups.in_progress} onCardClick={handleCardClick} onCardCtxMenu={isAdmin ? handleCardCtxMenu : undefined} onCardRegister={setHeldCard} onCardReactivateSku={(isAdmin || isManager) ? handleReactivateSkus : undefined} onCardCancelHeld={isAdmin ? (c) => handleAdminAction("cancel_handling", c) : undefined} onReactivateNf={isAdmin ? askReactivateNf : undefined} isEntrada={fileTypeView === 'entrada'} />
          <KanbanColumn title="Finalizado"  status="completed"   cards={groups.completed}   onCardClick={handleCardClick} onCardCtxMenu={isAdmin ? handleCardCtxMenu : undefined} onCardRegister={setHeldCard} onCardReactivateSku={(isAdmin || isManager) ? handleReactivateSkus : undefined} onCardCancelHeld={isAdmin ? (c) => handleAdminAction("cancel_handling", c) : undefined} onReactivateNf={isAdmin ? askReactivateNf : undefined} isEntrada={fileTypeView === 'entrada'} />
        </div>
        )}
      </div>

      {nfOrphans.length > 0 && (
        <div className="rounded-xl border border-bad/40 bg-bad/10 px-4 py-3 space-y-1">
          <p className="text-xs font-semibold text-bad">NF sem card no Manuseios</p>
          {nfOrphans.flatMap(c => (c.nf_matches ?? []).map(m => {
            const [y, mo, d] = c.session_date.slice(0, 10).split('-');
            return (
              <p key={`${c.card_id}_${m.order_id}`} className="text-sm text-t1">
                <span className="font-mono font-bold">NF {m.nf_number}</span>
                {' · '}{c.seller_name}{' · '}{NF_MATCH_LABEL[m.situation] ?? m.situation}{' · '}{d}/{mo}
                {isAdmin && m.situation === 'inactive' && (
                  <button
                    onClick={() => askReactivateNf(m.order_id, String(m.nf_number))}
                    className="ml-3 px-2 py-0.5 rounded-md text-xs font-semibold text-white bg-ok hover:opacity-90"
                  >
                    Reativar
                  </button>
                )}
              </p>
            );
          }))}
        </div>
      )}

      {!isLoading && filtered.length === 0 && !(nfMode && nfOrphans.length > 0) && (
        <div className="text-center py-20 text-t5">
          <Package size={48} className="mx-auto mb-4 opacity-30" />
          <p className="text-sm font-medium">
            {nfMode ? (nfFetching || nfTerm !== searchDigits ? 'Procurando a NF...' : `Nenhuma NF com "${searchDigits}" neste período`) : 'Nenhum card encontrado'}
          </p>
          <p className="text-xs mt-1">Ajuste os filtros ou importe um arquivo no Dashboard</p>
        </div>
      )}

      {isAdmin && reactivateNf && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => !reactivatingNf && setReactivateNf(null)}>
          <div className="w-full max-w-sm rounded-xl border border-line bg-surface p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}>
            <p className="text-base font-semibold text-t1">Reativar a NF {reactivateNf.nfNumber}?</p>
            <p className="text-sm text-t2">
              Ela volta para "a conferir", do zero, e o estoque baixa de novo
              (ou fica pendente se faltar transportadora ou produto cadastrado).
            </p>
            <div className="flex justify-end gap-2">
              <button disabled={reactivatingNf} onClick={() => setReactivateNf(null)}
                className="px-3 py-1.5 rounded-lg text-sm text-t2 border border-line hover:bg-black/10">
                Cancelar
              </button>
              <button disabled={reactivatingNf}
                onClick={async () => {
                  setReactivatingNf(true);
                  try {
                    const res = await scanningApi.reactivateOrder(reactivateNf.orderId);
                    toast.success(res.data?.message || `NF ${reactivateNf.nfNumber} reativada`);
                    setReactivateNf(null);
                    refetch();
                    refetchNf();
                  } catch (err: any) {
                    toast.error(err?.response?.data?.detail || 'Erro ao reativar NF');
                  } finally {
                    setReactivatingNf(false);
                  }
                }}
                className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white bg-ok hover:opacity-90 disabled:opacity-50">
                {reactivatingNf ? 'Reativando...' : 'Reativar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cadastro de produto faltante direto do card (entrada e saída) */}
      {heldCard && (
        <HeldProductModal
          card={heldCard}
          onClose={() => setHeldCard(null)}
          onRegistered={() => refetch()}
        />
      )}

      {/* ── Admin overlays ─────────────────────────────────────────────────── */}

      {/* Context menu (right-click) */}
      {isAdmin && ctxMenu && (
        <CardContextMenu
          menu={ctxMenu}
          onAction={handleAdminAction}
          onClose={() => setCtxMenu(null)}
        />
      )}

      {/* Confirmation modal */}
      {isAdmin && confirmAction && (
        <ConfirmAdminModal
          action={confirmAction.action}
          card={confirmAction.card}
          onConfirm={executeAdminAction}
          onCancel={() => setConfirmAction(null)}
          loading={actionLoading}
        />
      )}
    </div>
  );
}
