/**
 * WMS Kiwkiw - Interface de Bipagem (Scanner) v2
 * Fluxo: Scan NFe → Abre pedido → Scan produtos
 * Design visual, robusto e à prova de erros.
 */

import { Fragment, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from 'react-query';
import {
  CheckCircle, XCircle, AlertTriangle, ScanLine, Package,
  LogOut, Pause, KeyRound, ClipboardList, Plus, X,
  Ban, RotateCcw, Search, CalendarDays,
} from 'lucide-react';
import { scanningApi, cadastrosApi, CANONICAL_BOXES, PROPRIO_BOXES, SellerOwnBox } from '../api';
import type { EntryConference } from '../api';
import toast from 'react-hot-toast';
import ThemeToggle from '../components/ThemeToggle';
import InterruptReasonModal from '../components/InterruptReasonModal';
import type { InterruptReasonPayload } from '../components/InterruptReasonModal';

// ─── Types ─────────────────────────────────────────────────

interface SessionOrderItem {
  sku: string;
  product_name: string;
  quantity: number;
  scanned: number;
  barcode_seller: string | null;   // código físico da etiqueta — único aceito na bipagem
  product_id: number | null;
}

interface SessionOrder {
  id: number;
  nf_number: string;
  customer_name: string;
  seller: string | null;
  seller_id: number | null;
  carrier: string;
  status: string;
  is_inactive: boolean;
  items_total: number;
  items_scanned: number;
  items: SessionOrderItem[];
  /** 'entrada' | 'saida' — só a entrada aceita bipagem por quantidade */
  file_type: string;
  /** Conferência de entrada pausada — continua EM ABERTO, só sinaliza a parada. */
  is_paused?: boolean;
}

interface ScanLog {
  id: number;
  timestamp: string;
  sku: string;
  is_error: boolean;
  error_message: string | null;
  operator_name: string;
  order_nf: string;
  quantity: number;
}

/** Teto por bipe — espelha MAX_SCAN_QUANTITY do backend (routers/scanning.py). */
const MAX_SCAN_QTY = 9999;
/** Acima disso a tela pede confirmação antes de enviar. */
const QTY_CONFIRM_THRESHOLD = 100;

/** Parado esse tempo na pesquisa, o cursor volta para o campo do leitor. */
const SEARCH_IDLE_MS = 8000;

type StatusView = 'todas' | 'nao_bipadas' | 'bipadas';
const STATUS_VIEWS: { value: StatusView; label: string; hint: string }[] = [
  { value: 'todas', label: 'Todas', hint: 'Todas as NFs' },
  { value: 'nao_bipadas', label: 'Falta', hint: 'Só as não bipadas' },
  { value: 'bipadas', label: 'Feitas', hint: 'Só as concluídas e interrompidas' },
];

/** Compara texto sem diferenciar maiúscula nem acento. */
const normalizeText = (text: string) =>
  text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

type FeedbackState = 'idle' | 'success' | 'error' | 'warning';
interface Feedback { state: FeedbackState; title: string; message: string; }
interface ProductModalState {
  mode: 'create' | 'view';
  item: SessionOrderItem;
  seller_id: number | null;
  seller_name: string;
  product_id: number | null;
}

// ─── Helpers: produto da NF ──────────────────────────────
// 01/12/2026: sem foto, para caber o máximo de SKUs na tela. Quadrinho para o que
// ainda falta bipar (e, na entrada, o que chegou a mais); linha fina para o que
// já está completo.

interface ItemProps {
  item: SessionOrderItem;
  isFlashing?: boolean;
  onRightClick?: (e: React.MouseEvent) => void;
}

function ItemCard({
  item, isFlashing, isFirst, expiry, onRightClick,
}: ItemProps & {
  /** Primeiro da fila — destaque só pela cor */
  isFirst?: boolean;
  /** Vencimentos a usar neste SKU (FEFO). Vazio/undefined = nada a avisar. */
  expiry?: { expiry_date: string; quantity: number; vencido: boolean; lot_name?: string | null }[];
}) {
  const done = item.scanned >= item.quantity;
  const inProgress = item.scanned > 0 && !done;
  // Só na entrada: chegou mais do que a NF previa. Fica visível no card para o
  // operador não descobrir a diferença só no fim.
  const over = item.scanned > item.quantity;

  // Estilo do card
  let cardClass = 'bg-surface border-line-strong/60';
  if (isFlashing)      cardClass = 'bg-green-800/60 border-ok ring-2 ring-green-400/70 scale-[1.02]';
  else if (over)       cardClass = 'bg-warn-soft border-warn/60';
  else if (isFirst)    cardClass = 'bg-brand-soft border-violet-400 ring-2 ring-violet-400/30';
  else if (inProgress) cardClass = 'bg-info-soft border-info/50';

  return (
    <div
      data-sku={item.sku}
      className={`flex flex-col gap-1 min-h-[96px] rounded-xl border px-2.5 py-2 transition-all ${onRightClick ? 'cursor-context-menu' : ''} select-none ${cardClass}`}
      onContextMenu={onRightClick}
    >
      <p className="flex-1 text-[15px] font-bold text-t1 leading-tight break-words">
        {item.product_name}
      </p>

      {/* Aviso de vencimento (FEFO) */}
      {!done && expiry && expiry.length > 0 && (() => {
        const fmt = (iso: string) => iso.split('-').reverse().join('/');
        const anyVencido = expiry.some(e => e.vencido);
        // Com lote: "L2501 — vence 15/03/2027". Sem lote: só a data (como antes).
        const um = (e: { expiry_date: string; lot_name?: string | null }) =>
          e.lot_name ? `${e.lot_name} (${fmt(e.expiry_date)})` : fmt(e.expiry_date);
        const temLote = expiry.some(e => !!e.lot_name);
        const texto = expiry
          .map(e => expiry.length > 1 ? `${um(e)} · ${e.quantity} un` : um(e))
          .join(' e ');
        return (
          <div>
            <span
              className={`inline-block text-[11px] font-bold px-2 py-0.5 rounded-lg border ${
                anyVencido
                  ? 'bg-bad text-white border-bad'
                  : 'bg-amber-500/15 text-warn border-warn/40'
              }`}
              title={anyVencido ? 'Este vencimento já venceu' : 'Vencimento mais próximo a separar'}
            >
              {anyVencido ? '⚠ VENCIDO — ' : ''}{temLote ? 'Usar o lote' : 'Usar o vencimento'} {texto}
            </span>
          </div>
        );
      })()}

      <div className="flex items-end justify-between gap-2">
        <div className="min-w-0">
          {/* Badge SEM CADASTRO */}
          {!item.barcode_seller && (
            <span className="inline-block bg-yellow-500/20 border border-warn/30 text-warn text-[9px] px-1.5 py-0.5 rounded-full font-bold">
              SEM CADASTRO
            </span>
          )}
          <p className="text-xs font-mono text-t3 break-all">{item.sku}</p>
          {item.barcode_seller && (
            <p className="text-[13px] font-mono font-bold text-warn break-all" title="Cód. barras">
              ▮ {item.barcode_seller}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          {over && (
            <span className="text-[11px] font-bold text-warn bg-amber-500/15 border border-warn/30 px-1.5 py-0.5 rounded-full whitespace-nowrap">
              +{item.scanned - item.quantity}
            </span>
          )}
          <span className={`text-[28px] leading-none font-black ${over ? 'text-warn' : inProgress ? 'text-info' : done ? 'text-ok' : 'text-t2'}`}>
            {item.scanned}
            <span className="text-lg text-t4">/{item.quantity}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

/** Produto completo: uma linha fina no fim da lista. */
function DoneLine({ item, isFlashing, onRightClick }: ItemProps) {
  return (
    <div
      data-sku={item.sku}
      className={`flex items-center gap-3 rounded-md border px-3 py-1 text-[11px] transition-all select-none ${onRightClick ? 'cursor-context-menu' : ''} ${
        isFlashing ? 'bg-green-800/60 border-ok ring-2 ring-green-400/70' : 'bg-ok-soft border-ok/20 opacity-60'
      }`}
      onContextMenu={onRightClick}
    >
      <span className="flex items-center gap-1 w-16 flex-shrink-0 font-bold text-ok">
        <CheckCircle size={12} /> {item.scanned}/{item.quantity}
      </span>
      <span className="min-w-0 break-words text-t2">{item.product_name}</span>
      <span className="ml-auto flex-shrink-0 font-mono text-t3">{item.sku}</span>
      {item.barcode_seller && (
        <span className="flex-shrink-0 font-mono text-t3">▮ {item.barcode_seller}</span>
      )}
    </div>
  );
}

// ─── Main Page ───────────────────────────────────────────

export default function ScannerPage() {
  const { sessionId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const sellerIdParam = searchParams.get('seller_id');
  const sellerId = sellerIdParam ? Number(sellerIdParam) : undefined;
  // NF achada pela busca do Manuseios (17/12/2026): vai para o topo da lista,
  // destacada. Só posiciona — não abre a NF.
  const focusOrderId = Number(searchParams.get('nf_order')) || undefined;
  const qc = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef<HTMLDivElement>(null);

  const userStr = localStorage.getItem('wms_user');
  const user = userStr ? JSON.parse(userStr) : { id: 1, name: 'Operador' };
  const isAdmin = user?.role === 'admin';
  // Abrir NF pelo clique (etiqueta que não lê): só admin e gerente. Operador não.
  const canOpenByClick = user?.role === 'admin' || user?.role === 'manager';

  // ── 1b: Restaura NF ativa do sessionStorage ao dar refresh ──
  const storedOrderId = sessionStorage.getItem(`scanner_${sessionId}_activeOrder`);
  const [activeOrderId, setActiveOrderId] = useState<number | null>(
    storedOrderId ? Number(storedOrderId) : null
  );
  const [localOrders, setLocalOrders] = useState<SessionOrder[]>([]);
  // Data do envio do arquivo ('AAAA-MM-DD'), mostrada no alto da coluna das notas.
  const [sessionDate, setSessionDate] = useState<string | null>(null);
  // ── Filtro local "esconder NFs que contêm um SKU" ────────────
  // Puramente visual e local ao navegador/login. Sobrevive a F5 via
  // sessionStorage, mas é limpo ao sair da bipagem. Não mexe em progresso
  // real, contagem de manuseio, faturamento nem backend.
  const hiddenSkusKey = `scanner_${sessionId}_hiddenSkus`;
  const [hiddenSkus, setHiddenSkus] = useState<string[]>(() => {
    try {
      const raw = sessionStorage.getItem(hiddenSkusKey);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch { return []; }
  });
  useEffect(() => {
    try {
      if (hiddenSkus.length > 0) sessionStorage.setItem(hiddenSkusKey, JSON.stringify(hiddenSkus));
      else sessionStorage.removeItem(hiddenSkusKey);
    } catch { /* ignore */ }
  }, [hiddenSkus, hiddenSkusKey]);
  // ── Filtro local por situação da NF (bipada / não bipada) ────
  // Só visual da lista lateral. NÃO lembra a escolha (nem após F5) e NÃO bloqueia
  // abrir/bipar NF escondida — diferente do filtro de SKU. Não altera os
  // contadores de progresso. "Bipada" = concluída ou interrompida.
  const [statusView, setStatusView] = useState<StatusView>('todas');
  // ── Pesquisa na lista de NFs (número; acha também pelo cliente) ─
  const [nfSearch, setNfSearch] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchIdleRef = useRef<number>();
  const [feedback, setFeedback] = useState<Feedback>({ state: 'idle', title: '', message: '' });
  const [flashedSku, setFlashedSku] = useState<string | undefined>(); // 1a: flash visual
  const [barcodeInput, setBarcodeInput] = useState('');
  // Quantidade do próximo bipe (só entrada). String para o campo aceitar ficar
  // vazio enquanto o operador digita; convertida na hora de enviar.
  const [qtyInput, setQtyInput] = useState('1');
  const qtyRef = useRef<HTMLInputElement>(null);
  const [scanning, setScanning] = useState(false);
  const [showInterruptDialog, setShowInterruptDialog] = useState(false);
  const [interruptReason, setInterruptReason] = useState('');
  const [showExitDialog, setShowExitDialog] = useState(false); // 1b: confirmar saída
  const [exitReason, setExitReason] = useState('');
  // ── Finalizar conferência de ENTRADA (24/08/2026) ─────────
  // `entryConference` guarda o preview vindo do backend; enquanto ele existe, o
  // modal de conferência está aberto. Nada foi gravado ainda nesse ponto.
  const [entryConference, setEntryConference] = useState<EntryConference | null>(null);
  const [finalizingEntry, setFinalizingEntry] = useState(false);
  // Admin: lançar a NF pela quantidade da NF, sem bipar (modo from_nf).
  const [fromNfReason, setFromNfReason] = useState('');
  // Correções de contagem feitas na conferência (por SKU). Vivem só na tela até
  // o "Confirmar": o servidor revalida e os bipes originais não são alterados.
  const [entryEdits, setEntryEdits] = useState<Record<string, { counted: number; reason: string }>>({});
  // Linha em edição (campos do formulário) e correção aguardando o "tem certeza?".
  const [editingSku, setEditingSku] = useState<{ sku: string; value: string; reason: string } | null>(null);
  const [editConfirm, setEditConfirm] = useState<{ sku: string; name: string; from: number; to: number; reason: string } | null>(null);
  // Lock por seller: outro operador já bipando NF do mesmo seller — confirmação
  // ── Caixa sugerida ────────────────────────────────────────
  const [boxSuggested, setBoxSuggested]   = useState<string | null>(null);
  // Várias caixas por NF (02/12/2026): a lista é a verdade; `boxUsed` é a 1ª
  // (é o que as travas de concluir/interromper já olham).
  const [boxList, setBoxList]             = useState<string[]>([]);
  // Caixas próprias do seller da NF aberta: ligadas e apelido (14/12/2026).
  // null = ainda não chegou — a linha delas só aparece depois, para o operador
  // não clicar numa caixa que esse seller não usa.
  const [ownBoxes, setOwnBoxes]           = useState<SellerOwnBox[] | null>(null);
  const ownBoxRow: string[] = (ownBoxes ?? []).filter(b => b.enabled).map(b => b.box_key);
  const boxName = (key: string) => ownBoxes?.find(b => b.box_key === key)?.label || key;
  const boxUsed: string | null = boxList[0] ?? null;
  // "3 ×2 + Própria M" — mesma caixa repetida vira ×N
  const boxSummary = (() => {
    const counts = new Map<string, number>();
    boxList.forEach(b => counts.set(b, (counts.get(b) ?? 0) + 1));
    return Array.from(counts.entries()).map(([b, n]) => (n > 1 ? `${boxName(b)} ×${n}` : boxName(b))).join(' + ');
  })();
  const [boxSaving, setBoxSaving]         = useState(false);
  // Pisca o selo da caixa em vermelho por alguns segundos quando se tenta
  // interromper sem caixa salva (15/10/2026).
  const [boxAlert, setBoxAlert]           = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    x: number; y: number; item: SessionOrderItem;
  } | null>(null);
  const [productModal, setProductModal] = useState<ProductModalState | null>(null);
  const [productForm, setProductForm] = useState({ name: '', barcode_seller: '', box_type: '', unit_value: 0 });
  const [savingProduct, setSavingProduct] = useState(false);
  // ── Inativar/reativar NF (admin) ────────────────────────────
  const [showInactive, setShowInactive] = useState(false);
  const [deactivateTarget, setDeactivateTarget] = useState<SessionOrder | null>(null);
  const [auditOrder, setAuditOrder] = useState<SessionOrder | null>(null);
  const [deactivateReason, setDeactivateReason] = useState('');
  const [deactivating, setDeactivating] = useState(false);
  const [reactivatingId, setReactivatingId] = useState<number | null>(null);

  // Fetch orders
  const { data: ordersRaw = [], isLoading, isError, error } = useQuery(
    ['session-orders', sessionId, sellerId, isAdmin && showInactive],
    async () => {
      const r = await scanningApi.sessionOrders(Number(sessionId), sellerId, isAdmin && showInactive);
      const raw = Array.isArray(r.data) ? r.data : (r.data?.orders ?? []);
      setSessionDate((r.data as any)?.session_date ?? null);
      return (raw as any[]).map((o): SessionOrder => ({
        id: o.id,
        nf_number: o.nf_number,
        customer_name: o.customer_name,
        seller: o.seller ?? null,
        seller_id: o.seller_id ?? null,
        carrier: o.carrier ?? '',
        status: o.status,
        is_inactive: o.is_inactive ?? (o.status === 'inactive'),
        file_type: o.file_type ?? 'saida',
        items_total: o.total_items ?? o.items_total ?? 0,
        items_scanned: o.scanned_items ?? o.items_scanned ?? 0,
        items: (o.items ?? []).map((it: any) => ({
          sku: it.sku,
          product_name: it.product_name,
          quantity: it.quantity,
          scanned: it.scanned ?? 0,
          barcode_seller: it.barcode_seller ?? null,
          product_id: it.product_id ?? null,
        })),
      }));
    },
    {
      // Com NF aberta o operador foca só nela — não recarrega em segundo plano.
      // Sem NF aberta, atualiza a cada 60s (era 15s) para ver o progresso geral.
      refetchInterval: activeOrderId ? false : 60000,
      enabled: !!sessionId,
    },
  );

  // Sync remote → local: só quando o dado do servidor MUDA de verdade
  // (ordersRaw), nunca por causa do liga/desliga de `scanning` a cada bipe —
  // senão essa sincronização reaplica um ordersRaw ainda velho por cima da
  // atualização otimista que acabamos de fazer em handleProductScan, e a tela
  // parece "não atualizar na hora" mesmo bipando com sucesso.
  useEffect(() => {
    if (ordersRaw.length > 0) {
      setLocalOrders(ordersRaw);
    }
  }, [ordersRaw]);

  // Limpa activeOrderId stale: se a lista carregou mas o pedido não está nela
  // (ex: sessionStorage de visita anterior, ou pedido de outro seller)
  useEffect(() => {
    if (!scanning && localOrders.length > 0 && activeOrderId !== null) {
      const found = localOrders.find(o => o.id === activeOrderId);
      if (!found) {
        sessionStorage.removeItem(`scanner_${sessionId}_activeOrder`);
        setActiveOrderId(null);
      }
    }
  }, [localOrders, activeOrderId, scanning, sessionId]);

  // Restaura foco no input após cada scan completo (scanning true → false).
  // O useEffect dispara após o React re-renderizar com scanning=false,
  // garantindo que o input já está habilitado no DOM quando .focus() é chamado.
  useEffect(() => {
    if (!scanning) {
      inputRef.current?.focus();
    }
  }, [scanning]);

  // Auto-focus input. Troca de NF também zera a quantidade — ela é sempre
  // relativa à caixa que está na bancada agora.
  useEffect(() => {
    inputRef.current?.focus();
    setQtyInput('1');
  }, [activeOrderId]);

  // Re-foca o input quando perde foco (exceto se outro input/button ganhou foco)
  const handleScanInputBlur = () => {
    setTimeout(() => {
      if (document.activeElement === document.body || document.activeElement === null) {
        inputRef.current?.focus();
      }
    }, 100);
  };

  // 1b: Persiste NF ativa no sessionStorage (sobrevive a F5)
  useEffect(() => {
    if (sessionId) {
      if (activeOrderId !== null) {
        sessionStorage.setItem(`scanner_${sessionId}_activeOrder`, String(activeOrderId));
      } else {
        sessionStorage.removeItem(`scanner_${sessionId}_activeOrder`);
      }
    }
  }, [activeOrderId, sessionId]);

  // ── Busca caixa sugerida quando muda o pedido ───────────────
  // Caixa padrão do seller (05/11/2026): se a NF de SAÍDA ainda não tem caixa e o
  // seller tem padrão configurado, grava como se o operador tivesse clicado nela.
  // Roda uma vez por NF (ref) e só depois que a NF aparece em localOrders, pra
  // saber se é saída e se ainda está aberta. O operador pode trocar depois.
  const defaultBoxTried = useRef<Set<number>>(new Set());
  const activeOrderLoaded = localOrders.some(o => o.id === activeOrderId);
  useEffect(() => {
    if (!activeOrderId) { setBoxSuggested(null); setBoxList([]); setOwnBoxes(null); return; }
    const orderId = activeOrderId;
    // Todas ligadas, com o nome padrão: servidor ainda na versão antiga ou falha.
    const allOwn = PROPRIO_BOXES.map(k => ({ box_key: k as string, enabled: true, label: null }));
    setOwnBoxes(null);   // a NF anterior pode ser de outro seller
    scanningApi.suggestedBox(orderId).then(async r => {
      setBoxSuggested(r.data.suggested);
      setOwnBoxes(r.data.own_boxes ?? allOwn);
      setBoxList(r.data.boxes ?? (r.data.box_used ? [r.data.box_used] : []));
      const ord = localOrders.find(o => o.id === orderId);
      if (
        !r.data.box_used && r.data.seller_default && ord
        && ord.file_type !== 'entrada'
        && !['completed', 'interrupted', 'cancelled'].includes(ord.status as string)
        && !defaultBoxTried.current.has(orderId)
      ) {
        defaultBoxTried.current.add(orderId);
        await handleBoxSave(r.data.seller_default, orderId);
      }
    }).catch(() => setOwnBoxes(prev => prev ?? allOwn));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeOrderId, activeOrderLoaded]);

  // Caixa padrão do seller: grava UMA caixa (substitui). Os botões usam handleBoxAdd.
  const handleBoxSave = async (val: string, forOrderId?: number) => {
    const orderId = forOrderId ?? activeOrderId;
    if (!orderId) return;
    setBoxSaving(true);
    try {
      const v = val.trim() || null;
      const res = await scanningApi.saveOrderBox(orderId, v);
      setBoxList(v ? [v] : []);
      afterBoxChange(res.data.order_completed, orderId);
    } catch { /* silent */ }
    finally { setBoxSaving(false); }
  };

  // Clique num botão de caixa ACRESCENTA uma caixa (a mesma pode repetir).
  const handleBoxAdd = async (box: string) => {
    if (!activeOrderId) return;
    const orderId = activeOrderId;
    setBoxSaving(true);
    try {
      const res = await scanningApi.addOrderBox(orderId, box);
      setBoxList(res.data.boxes);
      afterBoxChange(res.data.order_completed, orderId);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || 'Não foi possível adicionar a caixa');
    } finally { setBoxSaving(false); }
  };

  const handleBoxRemove = async (index: number) => {
    if (!activeOrderId) return;
    setBoxSaving(true);
    try {
      const res = await scanningApi.removeOrderBox(activeOrderId, index, boxList[index]);
      setBoxList(res.data.boxes);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || 'Não foi possível remover a caixa');
    } finally { setBoxSaving(false); inputRef.current?.focus(); }
  };

  const handleBoxClear = async () => {
    if (!activeOrderId) return;
    setBoxSaving(true);
    try {
      const res = await scanningApi.clearOrderBoxes(activeOrderId);
      setBoxList(res.data.boxes);
    } catch (e: any) {
      toast.error(e?.response?.data?.detail || 'Não foi possível limpar as caixas');
    } finally { setBoxSaving(false); inputRef.current?.focus(); }
  };

  const afterBoxChange = (orderCompleted: boolean, orderId: number) => {
    if (orderCompleted) {
      // Caixa era a última pendência (todos os itens já bipados) — conclui
      // igual ao fim de bipagem normal. Mudar o status aqui já recalcula
      // scanPhase para 'nfe' sozinho, liberando a próxima NF.
      setLocalOrders(prev => prev.map(o => (o.id === orderId ? { ...o, status: 'completed' } : o)));
      setFeedback({ state: 'success', title: '🎉 Pedido concluído!', message: 'NF finalizada. Escaneie a próxima NFe.' });
      setTimeout(() => setFeedback({ state: 'idle', title: '', message: '' }), 3000);
      // Devolve o foco pro leitor — sem isso o operador precisa clicar
      // manualmente pra abrir a próxima NF (mesmo padrão do else abaixo).
      setTimeout(() => inputRef.current?.focus(), 50);
    } else {
      // Ainda falta bipar item — devolve o foco pro código de barras, mesmo
      // padrão já usado no campo de quantidade (handleQtyKeyDown).
      inputRef.current?.focus();
    }
  };

  // Fecha context menu ao clicar fora
  useEffect(() => {
    const handler = () => setContextMenu(null);
    if (contextMenu) {
      document.addEventListener('click', handler);
      document.addEventListener('contextmenu', handler);
    }
    return () => {
      document.removeEventListener('click', handler);
      document.removeEventListener('contextmenu', handler);
    };
  }, [contextMenu]);

  // Handler de right-click num item
  const handleItemRightClick = useCallback((e: React.MouseEvent, item: SessionOrderItem) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, item });
  }, []);

  // Fetch scan logs
  const { data: scanLogs = [] } = useQuery(
    ['scan-logs', sessionId],
    () => (scanningApi as any).scanLogs
      ? (scanningApi as any).scanLogs(Number(sessionId)).then((r: any) => r.data)
      : Promise.resolve([]),
    { refetchInterval: 30000 },
  );

  const activeOrder = localOrders.find(o => o.id === activeOrderId) ?? null;
  // scanPhase = 'product' só se o pedido existe E não está concluído
  // (activeOrder null → stale ID, trata como 'nfe' para não travar a tela)
  const scanPhase: 'nfe' | 'product' =
    (activeOrderId === null || !activeOrder || activeOrder.status === 'completed') ? 'nfe' : 'product';

  // Consulta somente leitura (todos os cargos internos) de NF interrompida ou
  // concluída — reaproveita a mesma tela central de bipagem, sem os controles
  // que alteram algo. O campo de leitura continua na tela: ler uma etiqueta
  // fecha a consulta. Independente do fluxo real (activeOrderId/scanPhase).
  const isBipandoView = !!activeOrder && scanPhase === 'product';
  const isAuditView = !isBipandoView && !!auditOrder;
  const displayOrder: SessionOrder | null = isBipandoView ? activeOrder : (isAuditView ? auditOrder : null);

  // Vencimento a usar em cada SKU (FEFO decidido na importação). Só saída, só
  // leitura, uma consulta por NF aberta. Falha aqui nunca atrapalha a bipagem.
  const expiryOrderId = displayOrder && displayOrder.file_type !== 'entrada' ? displayOrder.id : null;
  const { data: expiryAllocs } = useQuery(
    ['order-expiry-allocation', expiryOrderId],
    () => scanningApi.orderExpiryAllocation(expiryOrderId!).then(r => r.data),
    { enabled: !!expiryOrderId, staleTime: 5 * 60 * 1000, retry: false },
  );

  // Outra NF na tela começa do alto da lista.
  useEffect(() => {
    itemsRef.current?.scrollTo({ top: 0 });
  }, [displayOrder?.id]);

  // Campo de quantidade só existe na ENTRADA (17/08/2026): uma caixa de entrada
  // pode ter 1.000 peças iguais. Na saída cada bipe é uma conferência de
  // separação e continua sendo 1 por vez. O backend também recusa quantidade > 1
  // fora da entrada — esta checagem aqui é só de interface.
  const isEntradaOrder = activeOrder?.file_type === 'entrada';
  const showQtyField = isEntradaOrder && scanPhase === 'product';

  // Caixa obrigatória só na SAÍDA (17/08/2026) — na entrada o badge nem
  // aparece, pra não sugerir uma exigência que não existe ali.
  const showBoxBadge = !isEntradaOrder && scanPhase === 'product';
  // Todos os itens já bipados (100%) mas ainda sem caixa salva: é o estado
  // que trava a conclusão do pedido. Calculado dos itens locais (não de um
  // estado à parte) pra sobreviver a F5/reload igual ao resto da tela.
  const awaitingBox =
    showBoxBadge && !boxUsed && !!activeOrder
    && (boxAlert || activeOrder.items.every(it => it.scanned >= it.quantity));

  // Interromper na SAÍDA exige caixa salva, mas só se algo já foi bipado
  // (pedido sem nenhuma bipagem não saiu fisicamente). O servidor também recusa.
  const needsBoxToInterrupt =
    !isEntradaOrder && !boxUsed && !!activeOrder && activeOrder.items.some(it => it.scanned > 0);
  const flashBoxAlert = () => {
    toast.error('Selecione a caixa antes de interromper');
    setBoxAlert(true);
    setTimeout(() => setBoxAlert(false), 4000);
  };

  // Gatilho real de atualização: assim que o pedido é concluído (sai de 'product'
  // pra 'nfe'), busca a lista da sessão uma vez — mostra o progresso de outros
  // operadores no momento em que o operador termina a NF dele, sem voltar a
  // recarregar tudo a cada bipe individual (o polling de 60s sozinho quase nunca
  // dispara pra quem bipa sem pausar — ver CLAUDE.md).
  const prevScanPhaseRef = useRef<'nfe' | 'product'>(scanPhase);
  useEffect(() => {
    if (prevScanPhaseRef.current === 'product' && scanPhase === 'nfe') {
      qc.invalidateQueries(['session-orders', sessionId, sellerId]);
    }
    prevScanPhaseRef.current = scanPhase;
  }, [scanPhase, sessionId, sellerId, qc]);

  const totalOrders = localOrders.length;
  // Interrompida conta como feita, igual ao Manuseios e ao botão "Feitas".
  const doneOrders = localOrders.filter(o => o.status === 'completed' || o.status === 'interrupted').length;
  // Cortado do texto, sem passar por Date, para o fuso não trocar o dia.
  const [dateYear, dateMonth, dateDay] = (sessionDate ?? '').slice(0, 10).split('-');
  const sessionDateLabel = dateDay ? `${dateDay}/${dateMonth}/${dateYear.slice(2)}` : null;
  const sessionPct = totalOrders > 0 ? Math.round((doneOrders / totalOrders) * 100) : 0;

  // Opções do filtro: SKUs distintos presentes nas NFs desta view.
  const skuOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const o of localOrders) {
      for (const it of o.items) {
        if (it.sku && !map.has(it.sku)) map.set(it.sku, it.product_name || '');
      }
    }
    return Array.from(map, ([sku, name]) => ({ sku, name }))
      .sort((a, b) => a.sku.localeCompare(b.sku));
  }, [localOrders]);

  // IDs das NFs escondidas pelo filtro (contêm ao menos um SKU escondido).
  const hiddenOrderIds = useMemo(() => {
    const set = new Set<number>();
    if (hiddenSkus.length === 0) return set;
    for (const o of localOrders) {
      if (o.items.some(it => hiddenSkus.includes(it.sku))) set.add(o.id);
    }
    return set;
  }, [localOrders, hiddenSkus]);

  // NF inativa (modo admin "Só NFs inativas") fica fora do filtro de situação.
  const hiddenByStatus = (o: SessionOrder) => {
    if (statusView === 'todas' || o.is_inactive) return false;
    const done = o.status === 'completed' || o.status === 'interrupted';
    return statusView === 'nao_bipadas' ? done : !done;
  };

  const visibleOrders = useMemo(
    () => localOrders.filter(o => !hiddenOrderIds.has(o.id) && !hiddenByStatus(o)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [localOrders, hiddenOrderIds, statusView],
  );
  const statusHiddenCount = useMemo(
    () => localOrders.filter(o => !hiddenOrderIds.has(o.id) && hiddenByStatus(o)).length,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [localOrders, hiddenOrderIds, statusView],
  );

  // ── NFe scan: open order ───────────────────────────────

  // `orderId` só vem do clique na lista (etiqueta que não lê).
  const handleNfeScan = useCallback(async (nfeKey: string, force: boolean = false, orderId?: number) => {
    if (!nfeKey.trim() || scanning) return;
    setScanning(true);
    try {
      const res = await (scanningApi as any).openByNfe(Number(sessionId), nfeKey.trim(), force, orderId);
      const data = res.data;
      if (data.success) {
        // A: se filtro de seller ativo, rejeita NFs de outros sellers
        if (sellerId) {
          const inFilteredList = localOrders.some(o => o.id === data.order_id);
          if (!inFilteredList) {
            setFeedback({
              state: 'error',
              title: '✗ NFe de outro seller',
              message: 'Esta NFe não pertence ao seller desta view. Use a sessão completa para acessá-la.',
            });
            setScanning(false);
            setBarcodeInput('');
            inputRef.current?.focus();
            return;
          }
        }
        // B: bloquear pedido interrompido — não pode ser reaberto
        const matchedOrder = localOrders.find(o => o.id === data.order_id);
        if (matchedOrder?.status === 'interrupted') {
          setFeedback({
            state: 'error',
            title: '✗ Pedido interrompido',
            message: `NF ${matchedOrder.nf_number} foi interrompida e não pode ser reaberta. Contate o supervisor.`,
          });
          setScanning(false);
          setBarcodeInput('');
          inputRef.current?.focus();
          return;
        }
        // Filtro local de SKU: NF escondida não pode ser aberta enquanto o
        // filtro estiver ativo (evita trabalhar por engano a NF que era pra
        // ficar de fora).
        if (hiddenOrderIds.has(data.order_id)) {
          setFeedback({
            state: 'error',
            title: '✗ NF escondida pelo filtro',
            message: `NF ${data.nf_number} está oculta pelo filtro de SKU. Limpe o filtro para bipá-la.`,
          });
          toast('NF escondida pelo filtro de SKU', { icon: '🚫', duration: 6000 });
          setScanning(false);
          setBarcodeInput('');
          inputRef.current?.focus();
          return;
        }
        setActiveOrderId(data.order_id);
        qc.invalidateQueries(['session-orders', sessionId, sellerId]);
        // Aviso explícito (não bloqueia): mesma NF já sendo bipada por outro
        // operador. Ver CLAUDE.md — dois operadores nunca deveriam abrir a
        // mesma NF; se acontecer, o supervisor precisa perceber na hora.
        if (data.warning) {
          setFeedback({ state: 'warning', title: '⚠️ NF já em bipagem', message: data.warning });
          toast(data.warning, { icon: '⚠️', duration: 8000, style: { fontWeight: 600 } });
        } else {
          setFeedback({ state: 'success', title: `✓ Pedido aberto`, message: `NF ${data.nf_number} — ${data.customer_name ?? ''}` });
        }
        // Update local order status to scanning
        setLocalOrders(prev => prev.map(o =>
          o.id === data.order_id && o.status === 'pending'
            ? { ...o, status: 'scanning' } : o
        ));
      } else if (data.blocked_reason === 'inactive') {
        // Só avisa e continua na bipagem, pronta para a próxima etiqueta.
        setFeedback({ state: 'error', title: '✗ NF inativada', message: data.message });
        toast.error(data.message, { duration: 6000 });
        qc.invalidateQueries(['session-orders', sessionId, sellerId]);
      } else if (data.blocked_reason === 'cancelled') {
        setFeedback({ state: 'error', title: '✗ NF cancelada', message: data.message });
        toast.error(data.message, { duration: 6000 });
        qc.invalidateQueries(['session-orders', sessionId, sellerId]);
      } else if (data.blocked_reason === 'missing_product') {
        // NF (entrada ou saída) com SKU sem produto cadastrado — impossível de
        // bipar. A mensagem do backend já lista os SKUs. Cadastre pelo card em
        // Manuseios ou pelo Dashboard e a NF volta sozinha.
        setFeedback({ state: 'error', title: '✗ SKU sem cadastro', message: data.message });
        toast.error(data.message, { duration: 8000 });
      } else if (data.blocked_reason === 'discontinued_sku') {
        // NF com SKU descontinuado (13/09/2026) — tratado como se não
        // existisse mais. Só reverte na aba "Descontinuados" do seller.
        setFeedback({ state: 'error', title: '✗ SKU descontinuado', message: data.message });
        toast.error(data.message, { duration: 8000 });
      } else {
        setFeedback({
          state: 'error',
          title: orderId ? '✗ Não foi possível abrir' : '✗ NFe não encontrada',
          message: data.message || 'Verifique a etiqueta',
        });
      }
    } catch (err: any) {
      // Clique na lista não tem atalho local: sem resposta do servidor não há
      // como conferir as travas nem registrar a abertura.
      if (orderId) {
        setFeedback({
          state: 'error',
          title: '✗ Não foi possível abrir',
          message: err?.response?.data?.detail || 'Tente novamente',
        });
        return;
      }
      // Fallback: try to match nf_number directly from local orders
      const matched = localOrders.find(o =>
        o.nf_number === nfeKey.trim() ||
        o.nf_number === nfeKey.trim().slice(-9)
      );
      if (matched) {
        if (matched.status === 'completed') {
          setFeedback({ state: 'warning', title: 'Pedido já concluído', message: `NF ${matched.nf_number} está completa` });
        } else if (matched.status === 'interrupted') {
          // B: pedido interrompido não pode ser reaberto via bipagem
          setFeedback({
            state: 'error',
            title: '✗ Pedido interrompido',
            message: `NF ${matched.nf_number} foi interrompida e não pode ser reaberta. Contate o supervisor.`,
          });
        } else if (hiddenOrderIds.has(matched.id)) {
          setFeedback({
            state: 'error',
            title: '✗ NF escondida pelo filtro',
            message: `NF ${matched.nf_number} está oculta pelo filtro de SKU. Limpe o filtro para bipá-la.`,
          });
          toast('NF escondida pelo filtro de SKU', { icon: '🚫', duration: 6000 });
        } else {
          setActiveOrderId(matched.id);
          setFeedback({ state: 'success', title: `✓ Pedido aberto`, message: `NF ${matched.nf_number} — ${matched.customer_name}` });
        }
      } else {
        setFeedback({ state: 'error', title: '✗ NFe não encontrada', message: 'Escaneie a etiqueta do pedido' });
      }
    } finally {
      setScanning(false);
      setBarcodeInput('');
      inputRef.current?.focus();
    }
  }, [scanning, sessionId, localOrders, hiddenOrderIds]);

  // ── Clique na NF da lista ───────────────────────────────
  // Todos os cargos. NF em aberto abre a bipagem sem ler a etiqueta; concluída
  // ou interrompida abre a consulta. Com outra NF aberta não faz nenhum dos
  // dois: a anterior ficaria pela metade, e a consulta guardada apareceria
  // sozinha quando ela fosse concluída.
  const warnNfStillOpen = (action: 'abrir' | 'consultar') => {
    if (!activeOrder) return;
    const nf = activeOrder.nf_number;
    const started = activeOrder.items.some(it => it.scanned > 0);
    toast.error(
      isEntradaOrder
        ? `Finalize ou pause a NF ${nf} antes de ${action} outra.`
        : started
          ? `Conclua ou interrompa a NF ${nf} antes de ${action} outra.`
          : `A NF ${nf} está aberta. Para ${action} outra, clique em "Sair da Bipagem" — nada foi bipado, ela não é interrompida.`,
      { duration: 7000 },
    );
  };

  const handleListOpen = (order: SessionOrder) => {
    if (isBipandoView && activeOrder) {
      if (order.id !== activeOrder.id) warnNfStillOpen('abrir');
      inputRef.current?.focus();
      return;
    }
    if (hiddenOrderIds.has(order.id)) {
      setFeedback({
        state: 'error',
        title: '✗ NF escondida pelo filtro',
        message: `NF ${order.nf_number} está oculta pelo filtro de SKU. Limpe o filtro para bipá-la.`,
      });
      toast('NF escondida pelo filtro de SKU', { icon: '🚫', duration: 6000 });
      inputRef.current?.focus();
      return;
    }
    setAuditOrder(null);
    handleNfeScan(order.nf_number, false, order.id);
  };

  const handleListConsult = (order: SessionOrder) => {
    // Leitura em andamento: a NF que ela abrir ficaria escondida atrás da consulta.
    if (scanning) return;
    if (isBipandoView && activeOrder) {
      if (order.id !== activeOrder.id) warnNfStillOpen('consultar');
    } else {
      setFeedback({ state: 'idle', title: '', message: '' });
      setAuditOrder(order);
    }
    inputRef.current?.focus();
  };

  // O botão de fechar some junto com a consulta: devolve o foco ao leitor.
  const closeAudit = () => {
    setAuditOrder(null);
    setTimeout(() => inputRef.current?.focus(), 50);
  };

  // ── Product scan ────────────────────────────────────────

  const handleProductScan = useCallback(async (barcode: string) => {
    if (!activeOrder || scanning || !barcode.trim()) return;
    if (activeOrder.status === 'completed') {
      setFeedback({ state: 'warning', title: 'Pedido concluído', message: 'Escaneie a próxima NFe para abrir o próximo pedido' });
      return;
    }

    // Quantidade só sai daqui na entrada — na saída vai sempre 1, mesmo que o
    // campo tenha sobrado com outro valor de uma NF anterior.
    const qty = isEntradaOrder ? Math.trunc(Number(qtyInput) || 1) : 1;
    if (isEntradaOrder && (qty < 1 || qty > MAX_SCAN_QTY)) {
      setFeedback({
        state: 'error',
        title: 'Quantidade inválida',
        message: `Digite um número de 1 a ${MAX_SCAN_QTY}.`,
      });
      qtyRef.current?.select();
      return;
    }
    // Confirmação acima de 100: pega o caso do operador bipar o código de barras
    // dentro do campo de quantidade sem perceber.
    if (qty > QTY_CONFIRM_THRESHOLD) {
      const ok = window.confirm(
        `Confirmar a entrada de ${qty} unidades de uma vez?\n\n` +
        `Se você digitou isso sem querer, cancele agora.`
      );
      if (!ok) {
        setBarcodeInput('');
        qtyRef.current?.select();
        return;
      }
    }

    setScanning(true);
    try {
      const res = await scanningApi.scan({
        session_id: Number(sessionId),
        order_id: activeOrder.id,
        barcode,
        operator_id: user.id,
        quantity: qty,
      });
      const data = res.data;

      if (data.success) {
        // O produto bipado sobe para o topo: a lista volta junto, senão quem
        // estava rolando não o vê.
        itemsRef.current?.scrollTo({ top: 0 });

        // 1a: Flash visual no card do item bipado (anel verde por 800ms)
        if (data.sku) {
          setFlashedSku(data.sku);
          setTimeout(() => setFlashedSku(undefined), 800);
        }

        // Atualiza o pedido ativo com o progresso que o próprio /scan já devolve
        // (order_progress) — não recarrega a lista inteira da sessão a cada
        // bipada. Fallback para incremento local se o servidor não mandar
        // order_progress por algum motivo.
        const progress = data.order_progress as
          | { items: { sku: string; scanned: number }[]; scanned: number }
          | undefined;
        setLocalOrders(prev => prev.map(o => {
          if (o.id !== activeOrder.id) return o;
          const newItems = progress
            ? o.items.map(it => {
                const p = progress.items.find(pi => pi.sku === it.sku);
                return p ? { ...it, scanned: p.scanned } : it;
              })
            : o.items.map(it => (
                // Na entrada o bipado pode passar do previsto (excedente), então
                // o fallback não trava no limite do item como fazia antes.
                it.sku === data.sku && (isEntradaOrder || it.scanned < it.quantity)
                  ? { ...it, scanned: it.scanned + qty }
                  : it
              ));
          const newScanned = progress
            ? progress.scanned
            : newItems.reduce(
                (acc, it) => acc + (isEntradaOrder ? it.scanned : Math.min(it.scanned, it.quantity)),
                0,
              );
          return {
            ...o,
            items: newItems,
            items_scanned: newScanned,
            status: data.status === 'order_complete' ? 'completed' : (o.status === 'pending' ? 'scanning' : o.status),
          };
        }));

        // Chegou mais do que a NF previa: registra o que foi contado, mas o
        // operador precisa avisar a empresa. Toast longo, fora do painel de
        // feedback, para não sumir com a próxima bipada.
        const over = data.over_quantity ?? 0;
        if (over > 0) {
          toast(
            `⚠️ Recebido ${over} a mais do que a NF ${activeOrder.nf_number} previa ` +
            `(${data.product_name ?? data.sku}). Comunique a empresa.`,
            { duration: 10000, icon: '📦' },
          );
        }

        if (data.status === 'order_complete' || data.status === 'completed') {
          setFeedback({ state: 'success', title: '🎉 Pedido concluído!', message: `NF ${activeOrder.nf_number} finalizada. Escaneie a próxima NFe.` });
          setTimeout(() => setFeedback({ state: 'idle', title: '', message: '' }), 3000);
        } else if (data.status === 'awaiting_box') {
          // Todos os itens bipados, mas caixa obrigatória (saída) ainda vazia —
          // o pedido não conclui e a próxima NF continua bloqueada até o
          // operador cadastrar a caixa (ver o badge 📦 vermelho pulsando).
          toast(
            `📦 Bipagem registrada — falta cadastrar a caixa pra concluir a NF ${activeOrder.nf_number}.`,
            { duration: 8000, icon: '📦' },
          );
          setFeedback({
            state: 'warning',
            title: '📦 Falta a caixa',
            message: `Todos os itens bipados — cadastre a caixa pra concluir a NF ${activeOrder.nf_number}.`,
          });
        } else if (isEntradaOrder && (data.items_remaining ?? 1) === 0) {
          // Entrada não conclui sozinha de propósito (pode chegar mais peça na
          // caixa seguinte). Aqui a contagem já cobre a NF inteira, então o
          // operador precisa saber que o Finalizar está pronto pra ser usado.
          setFeedback({
            state: over > 0 ? 'warning' : 'success',
            title: over > 0 ? '⚠️ Contado acima da NF' : '✓ Contagem completa',
            message: `${data.product_name ?? data.sku} — tudo da NF foi contado. Continue se ainda tiver caixa, ou clique em Finalizar.`,
          });
        } else {
          setFeedback({
            state: over > 0 ? 'warning' : 'success',
            title: over > 0 ? '⚠️ Bipado acima da NF' : '✓ Bipagem registrada',
            message: `${data.product_name ?? data.sku} — ${data.items_remaining ?? '?'} restante(s)`,
          });
        }

        // Atualiza só o log de bipagens (consulta leve e indexada). A lista
        // completa de pedidos da sessão NÃO é mais recarregada a cada bipe —
        // o order_progress acima já mantém o pedido ativo consistente.
        qc.invalidateQueries(['scan-logs', sessionId]);
      } else if (data.status === 'inactive') {
        setFeedback({ state: 'error', title: '✗ NF inativada', message: data.message });
        toast.error(data.message, { duration: 6000 });
        // Fecha a NF e continua na bipagem; a lista é recarregada pela troca de fase.
        setActiveOrderId(null);
      } else if (data.status === 'discontinued_sku') {
        // Segunda camada de defesa (13/09/2026) — na prática a NF já deveria
        // estar fora do manuseio antes de chegar aqui.
        setFeedback({ state: 'error', title: '✗ SKU descontinuado', message: data.message });
        toast.error(data.message, { duration: 8000 });
        setActiveOrderId(null);
      } else {
        setFeedback({ state: 'error', title: '✗ Código inválido', message: data.message ?? 'Produto não pertence a este pedido' });
      }
    } catch (err: any) {
      setFeedback({ state: 'error', title: 'Erro', message: err.response?.data?.detail || 'Tente novamente' });
    } finally {
      setScanning(false);
      setBarcodeInput('');
      // Volta sempre para 1: se o valor ficasse preso, o próximo produto entraria
      // com a quantidade da caixa anterior sem ninguém perceber.
      setQtyInput('1');
      inputRef.current?.focus();
    }
  }, [activeOrder, scanning, sessionId, user.id, qc, isEntradaOrder, qtyInput]);

  // ── Main scan handler ───────────────────────────────────

  const handleScan = useCallback((barcode: string) => {
    if (!barcode.trim()) return;

    if (scanPhase === 'nfe') {
      // Ler uma etiqueta durante a consulta fecha a consulta.
      setAuditOrder(null);
      handleNfeScan(barcode);
    } else {
      // 3E: If active order not completed, block NFe-length scans that don't match products
      // We just scan as product - backend will reject if wrong
      handleProductScan(barcode);
    }
  }, [scanPhase, handleNfeScan, handleProductScan]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') handleScan(barcodeInput);
  };

  // Enter/Tab no campo de quantidade devolve o foco ao código de barras — é ele
  // que precisa estar focado quando o leitor USB dispara (o leitor "digita" o
  // código e manda um Enter).
  const handleQtyKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      inputRef.current?.focus();
    }
  };

  // ── Pesquisa na lista de NFs ────────────────────────────────

  const searchQuery = normalizeText(nfSearch.trim());
  // Procura em TODAS as NFs, inclusive as escondidas pelos filtros.
  const searchResults = searchQuery
    ? localOrders.filter(o =>
        String(o.nf_number).toLowerCase().includes(searchQuery)
        || normalizeText(o.customer_name || '').includes(searchQuery))
    : [];
  const sessionSellers = Array.from(new Set(localOrders.map(o => o.seller).filter(Boolean))) as string[];
  const activeFilterCount = hiddenSkus.length + (isAdmin && showInactive ? 1 : 0);

  const clearSearchIdle = () => window.clearTimeout(searchIdleRef.current);
  const armSearchIdle = () => {
    clearSearchIdle();
    searchIdleRef.current = window.setTimeout(() => {
      if (document.activeElement === searchRef.current) inputRef.current?.focus();
    }, SEARCH_IDLE_MS);
  };
  useEffect(() => clearSearchIdle, []);

  // Abriu uma NF (bipagem ou consulta): a pesquisa já cumpriu o papel.
  useEffect(() => { setNfSearch(''); }, [activeOrderId, auditOrder?.id]);
  // Resultado novo começa do alto.
  useEffect(() => { listRef.current?.scrollTo({ top: 0 }); }, [searchQuery]);

  // Enter só filtra. A exceção é leitura que caiu aqui por engano: chave de 44
  // dígitos, ou código de produto da NF aberta que não bate com nenhuma NF
  // (código curto como "09" também é pedaço de número — aí é pesquisa, para não
  // registrar um bipe sem querer).
  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { inputRef.current?.focus(); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const value = nfSearch.trim();
    if (!value) { inputRef.current?.focus(); return; }
    const isNfeKey = /^\d{44}$/.test(value);
    const isOpenProduct = isBipandoView && searchResults.length === 0
      && !!activeOrder?.items.some(it => it.barcode_seller?.trim().toLowerCase() === value.toLowerCase());
    if (isNfeKey || isOpenProduct) {
      setNfSearch('');
      inputRef.current?.focus();
      handleScan(value);
    }
  };

  // ── Inativar/reativar NF (admin) ────────────────────────────

  const handleDeactivateOrder = async () => {
    if (!deactivateTarget || !deactivateReason.trim()) return;
    setDeactivating(true);
    try {
      const res = await scanningApi.deactivateOrder(deactivateTarget.id, deactivateReason.trim());
      toast.success(res.data.message || 'NF inativada');
      if (activeOrderId === deactivateTarget.id) {
        setActiveOrderId(null);
        setFeedback({ state: 'idle', title: '', message: '' });
      }
      setDeactivateTarget(null);
      setDeactivateReason('');
      qc.invalidateQueries(['session-orders', sessionId, sellerId]);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao inativar NF');
    } finally {
      setDeactivating(false);
    }
  };

  const handleReactivateOrder = async (orderId: number) => {
    setReactivatingId(orderId);
    try {
      const res = await scanningApi.reactivateOrder(orderId);
      toast.success(res.data.message || 'NF reativada');
      qc.invalidateQueries(['session-orders', sessionId, sellerId]);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao reativar NF');
    } finally {
      setReactivatingId(null);
    }
  };

  // ── Interromper (saída) / Pausar (entrada) ───────────────
  //
  // São coisas diferentes de propósito: interromper é carimbo DEFINITIVO (a NF
  // não reabre e conta como feita), enquanto pausar deixa tudo em aberto para
  // continuar depois — uma conferência de entrada pode levar dias. O backend
  // recusa interrupt em NF de entrada, então a escolha aqui não é cosmética.

  // 16/10/2026: na SAÍDA o motivo vem de uma LISTA (InterruptReasonModal) e o
  // seller o lê no Portal. Na entrada, Pausar continua com texto livre opcional.
  const INTERRUPT_REASON_MAX = 500;
  const [interruptSubmitting, setInterruptSubmitting] = useState(false);

  const handleInterrupt = async (payload?: InterruptReasonPayload) => {
    if (!activeOrder) return;
    if (!isEntradaOrder && !payload) return;
    try {
      setInterruptSubmitting(true);
      if (isEntradaOrder) {
        await scanningApi.pauseEntry(activeOrder.id, interruptReason || undefined);
        toast.success('Conferência pausada — a NF continua em aberto');
      } else {
        const res: any = await scanningApi.interrupt({
          session_id: Number(sessionId),
          order_id: activeOrder.id,
          operator_id: user.id,
          ...payload!,
        });
        toast.success(res?.data?.concluded ? 'Pedido concluído (SKU sem leitura)' : 'Pedido interrompido');
      }
      setActiveOrderId(null);
      setShowInterruptDialog(false);
      setInterruptReason('');
      setFeedback({ state: 'idle', title: '', message: '' });
      qc.invalidateQueries(['session-orders', sessionId, sellerId]);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || (isEntradaOrder ? 'Erro ao pausar' : 'Erro ao interromper'));
    } finally {
      setInterruptSubmitting(false);
    }
  };

  // ── Finalizar conferência de ENTRADA ─────────────────────
  //
  // Passo 1: pede o comparativo ao backend (nada é gravado) e abre o modal.
  // Passo 2 (handleConfirmEntryFinalize): confirma, e só então o estoque entra
  // pela quantidade CONTADA. Fechar o modal sem confirmar volta a bipar de onde
  // parou, sem perder nada.
  const handleOpenEntryConference = async () => {
    if (!activeOrder) return;
    setFinalizingEntry(true);
    try {
      // .data: o cliente devolve a resposta do axios, não o corpo (mesmo
      // padrão de res.data.order_completed em handleBoxSave).
      const res = await scanningApi.finalizeEntry(activeOrder.id, false);
      setEntryEdits({});
      setEditingSku(null);
      setEditConfirm(null);
      setEntryConference(res.data);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao montar a conferência');
    } finally {
      setFinalizingEntry(false);
    }
  };

  // Admin: abre a conferência no modo "lançar pela NF" (ignora a bipagem).
  // Serve para a NF aberta e para a NF clicada na lista, sem abrir a bipagem.
  const handleOpenFromNf = async (orderId: number) => {
    setFinalizingEntry(true);
    try {
      const res = await scanningApi.finalizeEntry(orderId, false, [], {});
      setEntryEdits({});
      setEditingSku(null);
      setEditConfirm(null);
      setFromNfReason('');
      setEntryConference(res.data);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao montar a conferência');
    } finally {
      setFinalizingEntry(false);
    }
  };

  // Linhas da conferência já com as correções aplicadas, divergentes primeiro e
  // as que bateram depois (dentro de cada grupo mantém a ordem por SKU do servidor).
  const confLines = (entryConference?.lines ?? []).map(ln => {
    const edit = entryEdits[ln.sku];
    const counted = edit ? edit.counted : ln.counted;
    const diff = counted - ln.expected;
    const status: 'ok' | 'over' | 'short' | 'missing' =
      diff === 0 ? 'ok' : counted === 0 ? 'missing' : diff > 0 ? 'over' : 'short';
    return { ...ln, counted, diff, status, edited: !!edit, originalCounted: ln.counted };
  });
  const confDivergent = confLines.filter(l => l.status !== 'ok');
  const confMatched = confLines.filter(l => l.status === 'ok');
  const confTotalCounted = confLines.reduce((acc, l) => acc + l.counted, 0);

  const startEditSku = (sku: string, counted: number) => {
    setEditingSku({ sku, value: String(counted), reason: entryEdits[sku]?.reason ?? '' });
  };

  // Passo 1 da correção: valida o que foi digitado e abre o "tem certeza?".
  const requestEditConfirm = () => {
    if (!editingSku) return;
    const line = confLines.find(l => l.sku === editingSku.sku);
    if (!line) return;
    const to = Number(editingSku.value);
    if (!Number.isInteger(to) || to < 0 || to > 999999) {
      toast.error('Digite um número inteiro de 0 a 999999.');
      return;
    }
    if (!editingSku.reason.trim()) {
      toast.error('Informe o motivo da correção.');
      return;
    }
    if (to === line.counted) {
      toast.error('A nova quantidade é igual à atual.');
      return;
    }
    setEditConfirm({
      sku: line.sku, name: line.product_name, from: line.counted, to,
      reason: editingSku.reason.trim(),
    });
  };

  // Passo 2: confirmado. Se voltou ao valor bipado originalmente, a correção some.
  const applyEdit = () => {
    if (!editConfirm) return;
    const line = confLines.find(l => l.sku === editConfirm.sku);
    setEntryEdits(prev => {
      const next = { ...prev };
      if (line && editConfirm.to === line.originalCounted) delete next[editConfirm.sku];
      else next[editConfirm.sku] = { counted: editConfirm.to, reason: editConfirm.reason };
      return next;
    });
    setEditConfirm(null);
    setEditingSku(null);
  };

  const handleConfirmEntryFinalize = async () => {
    const isFromNf = !!entryConference?.from_nf;
    const targetId = isFromNf ? entryConference!.order_id : activeOrder?.id;
    if (!targetId) return;
    if (isFromNf && !fromNfReason.trim()) {
      toast.error('Informe o motivo do lançamento sem bipagem.');
      return;
    }
    setFinalizingEntry(true);
    try {
      const adjustments = Object.entries(entryEdits).map(([sku, e]) => ({
        sku, counted: e.counted, reason: e.reason,
      }));
      const res = isFromNf
        ? await scanningApi.finalizeEntry(targetId, true, [], { reason: fromNfReason.trim() })
        : await scanningApi.finalizeEntry(targetId, true, adjustments);
      toast.success(res.data?.message || 'Conferência finalizada');
      setFromNfReason('');
      setEntryConference(null);
      setEntryEdits({});
      setEditingSku(null);
      setEditConfirm(null);
      if (!isFromNf || targetId === activeOrder?.id) {
        setActiveOrderId(null);
        setFeedback({ state: 'idle', title: '', message: '' });
      }
      qc.invalidateQueries(['session-orders', sessionId, sellerId]);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Erro ao finalizar a conferência');
    } finally {
      setFinalizingEntry(false);
    }
  };

  // ── Confirmar saída (pausa/interrompe automaticamente se NF aberta) ──
  // Sai da tela de bipagem sem tocar no pedido (limpa o estado local).
  const leaveScanner = () => {
    if (sessionId) {
      sessionStorage.removeItem(`scanner_${sessionId}_activeOrder`);
      sessionStorage.removeItem(hiddenSkusKey);
    }
    setHiddenSkus([]);
    setActiveOrderId(null);
    setShowExitDialog(false);
    setExitReason('');
    navigate('/manuseios');
  };

  // 16/10/2026: na SAÍDA o motivo vem da lista (InterruptReasonModal) e o seller
  // o lê no Portal; na entrada, Pausar e Sair continua com texto livre opcional.
  const handleConfirmExit = async (payload?: InterruptReasonPayload) => {
    if (activeOrder && scanPhase === 'product' && !isEntradaOrder && !payload) return;
    if (activeOrder && scanPhase === 'product') {
      try {
        setInterruptSubmitting(true);
        if (isEntradaOrder) {
          await scanningApi.pauseEntry(
            activeOrder.id,
            exitReason.trim() || 'Saída da bipagem pelo operador',
          );
          toast('Conferência pausada. Saindo...', { icon: '⏸' });
        } else {
          const res: any = await scanningApi.interrupt({
            session_id: Number(sessionId),
            order_id: activeOrder.id,
            operator_id: user.id,
            ...payload!,
          });
          if (res?.data?.concluded) toast('Pedido concluído (SKU sem leitura). Saindo...', { icon: '✅' });
          else toast('Pedido interrompido. Saindo...', { icon: '⚠️' });
        }
      } catch (err: any) {
        toast.error(
          err?.response?.data?.detail
          || (isEntradaOrder ? 'Erro ao pausar a conferência' : 'Erro ao interromper o pedido'),
        );
        // Falhou (ex.: motivo recusado): fica na bipagem em vez de sair com a NF aberta.
        if (needsBoxToInterrupt) {
          setBoxAlert(true);
          setTimeout(() => setBoxAlert(false), 4000);
        }
        setInterruptSubmitting(false);
        return;
      }
      setInterruptSubmitting(false);
    }
    leaveScanner();
  };

  // ── Salva produto inline (do modal de right-click) ──────
  const handleSaveProductInline = async () => {
    if (!productModal) return;
    if (!productForm.barcode_seller.trim()) {
      toast.error('Código de barras é obrigatório');
      return;
    }
    setSavingProduct(true);
    try {
      if (productModal.mode === 'create' && productModal.seller_id) {
        await cadastrosApi.createProduct({
          seller_id: productModal.seller_id,
          sku: productModal.item.sku,
          name: productForm.name || productModal.item.product_name,
          barcode_seller: productForm.barcode_seller.trim(),
          box_type: productForm.box_type || undefined,
          unit_value: productForm.unit_value || 0,
        });
        toast.success('Produto cadastrado!');
      } else if (productModal.mode === 'view') {
        // Atualiza produto existente pelo product_id
        if (!productModal.product_id) {
          toast.error('ID do produto não encontrado. Cadastre manualmente em Cadastros → Produtos.');
          return;
        }
        await cadastrosApi.updateProduct(productModal.product_id, {
          barcode_seller: productForm.barcode_seller.trim(),
          name: productForm.name || productModal.item.product_name,
          box_type: productForm.box_type || undefined,
        });
        toast.success('Código de barras atualizado!');
      }
      // Refresh dos pedidos para carregar o novo barcode_seller
      qc.invalidateQueries(['session-orders', sessionId, sellerId]);
      setProductModal(null);
      setTimeout(() => inputRef.current?.focus(), 50);
    } catch (err: any) {
      toast.error(err.response?.data?.detail || 'Erro ao salvar produto');
    } finally {
      setSavingProduct(false);
    }
  };

  // ── Feedback styles ──────────────────────────────────────

  const feedbackBg: Record<FeedbackState, string> = {
    idle: 'border-line bg-surface-2',
    success: 'border-ok/50 bg-ok-soft',
    error: 'border-2 border-red-400 bg-red-700',
    warning: 'border-2 border-warn bg-warn-soft',
  };

  const feedbackTextColor: Record<FeedbackState, string> = {
    idle: 'text-t4',
    success: 'text-ok',
    error: 'text-white',
    warning: 'text-warn',
  };

  const feedbackIcon: Record<FeedbackState, React.ReactNode> = {
    idle: scanPhase === 'nfe'
      ? <KeyRound size={20} className="text-t5 flex-shrink-0" />
      : <ScanLine size={20} className="text-t5 flex-shrink-0" />,
    success: <CheckCircle size={20} className="text-ok flex-shrink-0" />,
    error: <XCircle size={20} className="text-white flex-shrink-0" />,
    warning: <AlertTriangle size={20} className="text-warn flex-shrink-0" />,
  };

  // ── Sem sessionId: redireciona para Manuseios ──────────────────────────────
  if (!sessionId) {
    navigate('/manuseios', { replace: true });
    return null;
  }


  return (
    <div className="flex h-screen bg-app text-t1 overflow-hidden">

      {/* ── LEFT: order list ─────────────────────────── */}
      <aside className="w-[240px] bg-surface border-r border-line-soft flex flex-col flex-shrink-0">
        {/* Header */}
        <div className="px-2.5 py-2 border-b border-line-soft">
          <div className="flex items-baseline justify-between gap-2">
            <p className="text-[15px] font-bold truncate text-brand" title={sessionSellers.join(' · ')}>
              {/* Vários sellers: o nome de cada um aparece na própria nota */}
              {sessionSellers.length > 1 ? `${sessionSellers.length} sellers` : sessionSellers[0] || 'Bipagem'}
            </p>
            <p className="text-[10px] text-t4 whitespace-nowrap">Sessão #{sessionId}</p>
          </div>
          {sessionDateLabel && (
            <span
              title={`Enviado em ${sessionDateLabel}`}
              className="inline-flex items-center gap-1.5 mt-1.5 px-3 py-1 rounded-lg bg-violet-600 text-white text-[15px] font-extrabold"
            >
              <CalendarDays size={15} /> {sessionDateLabel}
            </span>
          )}
          <div className="w-full bg-surface-2 rounded-full h-1.5 mt-2">
            <div className="bg-violet-500 h-1.5 rounded-full transition-all" style={{ width: `${sessionPct}%` }} />
          </div>
          <p className="mt-1 text-[11px] text-t2" title={`${sessionPct}% da sessão`}>
            <b className="text-t1">{doneOrders}</b> de <b className="text-t1">{totalOrders}</b> {totalOrders === 1 ? 'nota feita' : 'notas feitas'}
          </p>

          {/* Pesquisa: número da nota (acha também pelo nome do cliente) */}
          <div className="relative mt-2">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4 pointer-events-none" />
            <input
              ref={searchRef}
              type="text"
              value={nfSearch}
              onChange={e => { setNfSearch(e.target.value); armSearchIdle(); }}
              onKeyDown={handleSearchKeyDown}
              onFocus={armSearchIdle}
              onBlur={clearSearchIdle}
              placeholder="Número da nota"
              aria-label="Pesquisar nota pelo número"
              autoComplete="off"
              className="w-full h-8 bg-surface-2 border border-line rounded-lg pl-8 pr-7 text-sm font-semibold text-t1 placeholder-t4 placeholder:font-normal outline-none focus:ring-2 focus:ring-violet-500 focus:border-violet-500"
            />
            {nfSearch && (
              <button
                onClick={() => { setNfSearch(''); inputRef.current?.focus(); }}
                title="Limpar pesquisa"
                className="absolute right-2 top-1/2 -translate-y-1/2 text-t4 hover:text-t1"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Situação (só visual, não bloqueia abrir) + demais filtros */}
          <div className="flex items-center gap-1.5 mt-1.5">
            <div className="flex flex-1 bg-surface-2 rounded-lg p-0.5">
              {STATUS_VIEWS.map(v => (
                <button
                  key={v.value}
                  onClick={() => { setStatusView(v.value); inputRef.current?.focus(); }}
                  title={v.hint}
                  className={`flex-1 py-1 rounded-md text-[11px] font-semibold transition ${
                    statusView === v.value ? 'bg-violet-600 text-white' : 'text-t3 hover:text-t1'
                  }`}
                >
                  {v.label}
                </button>
              ))}
            </div>
            {(skuOptions.length > 0 || isAdmin) && (
              <button
                onClick={() => { setShowFilters(s => !s); inputRef.current?.focus(); }}
                aria-expanded={showFilters}
                className={`flex items-center gap-1 h-7 px-2 rounded-lg border text-[11px] font-semibold transition ${
                  showFilters ? 'border-violet-400 text-brand bg-violet-500/15' : 'border-line text-t3 hover:text-t1'
                }`}
              >
                Filtros
                {activeFilterCount > 0 && (
                  <span className="min-w-[15px] px-1 rounded-full bg-amber-400 text-[9px] font-black text-gray-900 text-center">
                    {activeFilterCount}
                  </span>
                )}
              </button>
            )}
          </div>

          {showFilters && (
            <div className="mt-1.5 p-2 rounded-lg bg-surface-2 border border-line text-[10px]">
              {/* Filtro local: esconder NFs que contêm um SKU (ex.: produto que o
                  seller ainda não enviou). Só visual, só neste login, some ao sair. */}
              {skuOptions.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-t2">Esconder NFs com o SKU</span>
                    {hiddenSkus.length > 0 && (
                      <button onClick={() => { setHiddenSkus([]); inputRef.current?.focus(); }}
                        className="text-t4 hover:text-bad font-semibold">Limpar</button>
                    )}
                  </div>
                  <select
                    value=""
                    onChange={e => {
                      const v = e.target.value;
                      if (v && !hiddenSkus.includes(v)) setHiddenSkus(prev => [...prev, v]);
                      inputRef.current?.focus();
                    }}
                    className="w-full bg-surface border border-line rounded px-1.5 py-1 text-[10px] text-t2"
                  >
                    <option value="">+ escolher SKU…</option>
                    {skuOptions
                      .filter(o => !hiddenSkus.includes(o.sku))
                      .map(o => (
                        <option key={o.sku} value={o.sku}>
                          {o.sku}{o.name ? ` — ${o.name}` : ''}
                        </option>
                      ))}
                  </select>
                  {hiddenSkus.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1.5">
                      {hiddenSkus.map(sku => (
                        <span key={sku}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-semibold text-brand bg-violet-500/15">
                          {sku}
                          <button onClick={() => { setHiddenSkus(prev => prev.filter(s => s !== sku)); inputRef.current?.focus(); }}
                            className="hover:text-bad"><X size={9} /></button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {isAdmin && (
                <label className={`flex items-center gap-1.5 text-t2 cursor-pointer select-none ${skuOptions.length > 0 ? 'mt-2 pt-2 border-t border-line' : ''}`}>
                  <input
                    type="checkbox"
                    checked={showInactive}
                    onChange={e => { setShowInactive(e.target.checked); inputRef.current?.focus(); }}
                    className="w-3 h-3 accent-violet-500"
                  />
                  Só NFs inativas
                </label>
              )}
            </div>
          )}

          {searchQuery ? (
            <p className="mt-1.5 text-[10px] text-t3">
              {searchResults.length} nota{searchResults.length === 1 ? '' : 's'} encontrada{searchResults.length === 1 ? '' : 's'}
            </p>
          ) : hiddenOrderIds.size + statusHiddenCount > 0 && (
            <p className="mt-1.5 text-[10px] font-semibold text-warn">
              {hiddenOrderIds.size + statusHiddenCount} NF(s) escondida(s) pelo filtro
            </p>
          )}
        </div>

        {/* Order list — clicar abre a bipagem (NF em aberto) ou a consulta */}
        <div ref={listRef} className="flex-1 overflow-y-auto p-1.5">
          {isLoading ? (
            <p className="text-xs text-t4 text-center py-4">Carregando...</p>
          ) : isError ? (
            <p className="text-xs text-bad text-center py-4 px-2">
              {(error as any)?.response?.data?.detail || 'Erro ao carregar'}
            </p>
          ) : searchQuery && searchResults.length === 0 ? (
            <p className="text-[11px] text-t4 text-center py-4 px-2">
              Nenhuma nota encontrada. Se isto era uma bipagem, ela não foi registrada.
            </p>
          ) : !searchQuery && visibleOrders.length === 0 && localOrders.length > 0 ? (
            <p className="text-[11px] text-t4 text-center py-4 px-2">
              {statusView !== 'todas' && hiddenOrderIds.size === 0
                ? (statusView === 'nao_bipadas' ? 'Não há NFs pendentes.' : 'Nenhuma NF bipada ainda.')
                : 'Todas as NFs estão escondidas pelos filtros.'}
            </p>
          ) : (searchQuery ? searchResults : (() => {
            const focus = focusOrderId ? localOrders.find(o => o.id === focusOrderId) : undefined;
            return focus ? [focus, ...visibleOrders.filter(o => o.id !== focus.id)] : visibleOrders;
          })()).map(order => {
            const isActive = order.id === activeOrderId;
            const isFocus = !searchQuery && order.id === focusOrderId;
            const pct = order.items_total > 0 ? Math.round((order.items_scanned / order.items_total) * 100) : 0;
            const dotColor = order.is_inactive ? 'bg-red-500/60'
              : order.status === 'completed' ? 'bg-green-400'
              : order.status === 'scanning' ? 'bg-blue-400'
              : order.status === 'interrupted' ? 'bg-orange-400'
              : 'bg-gray-600';
            // A pesquisa também acha o que os filtros escondem — e avisa.
            const hiddenReason = !searchQuery ? null
              : hiddenOrderIds.has(order.id) ? 'escondida pelo filtro de SKU'
              : hiddenByStatus(order) ? `fora de "${STATUS_VIEWS.find(v => v.value === statusView)?.label}"`
              : null;
            const number = String(order.nf_number);
            const at = searchQuery ? number.toLowerCase().indexOf(searchQuery) : -1;
            const numberLabel = at < 0 ? number : (
              <>
                {number.slice(0, at)}
                <mark className="bg-violet-600 text-white rounded-sm">{number.slice(at, at + searchQuery.length)}</mark>
                {number.slice(at + searchQuery.length)}
              </>
            );
            // Com um seller só, o nome já está no alto da coluna.
            const showSeller = sessionSellers.length > 1 && !!order.seller;

            if (order.is_inactive) {
              return (
                <div key={order.id}
                  className="px-2.5 py-1.5 rounded-lg mb-1 border border-bad/10 bg-red-500/5 opacity-60">
                  <div className="flex items-center gap-1.5">
                    <div className={`w-2 h-2 rounded-full flex-shrink-0 ${dotColor}`} />
                    <p className="text-[17px] leading-tight font-mono font-bold text-t2 truncate flex-1">{numberLabel}</p>
                    <span className="text-[10px] font-semibold text-bad/70">inativa</span>
                  </div>
                  {showSeller && (
                    <p className="text-[10px] font-medium pl-3.5 truncate text-brand">{order.seller}</p>
                  )}
                  <p className="text-xs text-t2 truncate pl-3.5">{order.customer_name}</p>
                  <button
                    onClick={() => handleReactivateOrder(order.id)}
                    disabled={reactivatingId === order.id}
                    className="mt-1 ml-3.5 flex items-center gap-1 text-[10px] font-semibold text-ok hover:text-ok disabled:opacity-40"
                  >
                    <RotateCcw size={10} /> {reactivatingId === order.id ? 'Reativando...' : 'Reativar'}
                  </button>
                </div>
              );
            }

            const isAuditable = order.status === 'completed' || order.status === 'interrupted';

            return (
              <div key={order.id}
                // NF concluída/interrompida não reabre: o clique é a consulta.
                onClick={() => {
                  if (isActive) setNfSearch('');
                  if (isAuditable) handleListConsult(order);
                  else if (canOpenByClick) handleListOpen(order);
                }}
                title={isAuditable ? 'Clique para consultar' : canOpenByClick ? 'Clique para abrir esta NF' : undefined}
                className={`group px-2.5 py-1 rounded-lg mb-[3px] border transition ${(isAuditable || canOpenByClick) ? 'cursor-pointer hover:border-violet-500/40' : ''} ${isActive ? 'bg-violet-600/20 border-ok/40' : isFocus ? 'border-warn bg-warn/10' : 'border-transparent bg-surface-2/60'}`}>
                <div className="flex items-center gap-1.5">
                  <div className={`w-2 h-2 rounded-full flex-shrink-0 ${dotColor}`} />
                  <p className="text-[17px] leading-tight font-mono font-bold text-t1 truncate flex-1">{numberLabel}</p>
                  {isAdmin && (
                    <button
                      onClick={(e) => { e.stopPropagation(); setDeactivateTarget(order); setDeactivateReason(''); }}
                      title="Inativar NF"
                      className="opacity-0 group-hover:opacity-100 text-t5 hover:text-bad transition"
                    >
                      <Ban size={12} />
                    </button>
                  )}
                  <span className="text-[11px] font-bold text-t3">{pct}%</span>
                </div>
                {showSeller && (
                  <p className="text-[10px] font-medium pl-3.5 truncate text-brand">{order.seller}</p>
                )}
                <p className="text-xs text-t2 truncate pl-3.5" title={order.customer_name}>{order.customer_name}</p>
                {hiddenReason && (
                  <p className="ml-3.5 mt-0.5 inline-block rounded bg-warn-soft px-1.5 text-[10px] font-semibold text-warn">{hiddenReason}</p>
                )}
                {isAdmin && order.file_type === 'entrada' && !isAuditable && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handleOpenFromNf(order.id); }}
                    disabled={finalizingEntry}
                    title="Admin: lançar tudo pela NF, sem bipar"
                    className="hidden group-hover:block pl-3.5 text-[10px] font-semibold text-warn hover:underline disabled:opacity-40"
                  >
                    Lançar pela NF
                  </button>
                )}
                {/* Só na SAÍDA: na entrada a transportadora deixou de bloquear
                    (24/08/2026), então o aviso apontaria um impedimento que não
                    existe — e o operador iria atrás de resolver algo à toa. */}
                {!order.carrier && order.status !== 'completed' && order.file_type !== 'entrada' && (
                  <p className="text-[10px] font-semibold text-warn pl-3.5">🚚 sem transportadora</p>
                )}
                {order.is_paused && (
                  <p className="text-[10px] font-semibold text-info pl-3.5">⏸ conferência pausada</p>
                )}
              </div>
            );
          })}
        </div>

        {/* Actions */}
        <div className="p-2 border-t border-line-soft">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <p className="text-[10px] text-t4 truncate" title={user?.name}>
              <span className="font-medium">{user?.name}</span>
              <span className="text-t5 capitalize"> · {user?.role}</span>
            </p>
            <ThemeToggle className="!w-7 !h-7 flex-shrink-0" />
          </div>
          <button
            onClick={() => {
              if (isBipandoView) {
                // 16/10/2026: saída sem NENHUM SKU bipado sai direto, sem
                // interromper e sem pedir motivo (a NF fica como estava).
                if (!isEntradaOrder && activeOrder && !activeOrder.items.some(it => it.scanned > 0)) {
                  leaveScanner();
                } else {
                  setShowExitDialog(true);
                }
              } else if (isAuditView) {
                closeAudit();
              } else {
                if (sessionId) sessionStorage.removeItem(hiddenSkusKey);
                setHiddenSkus([]);
                navigate('/manuseios');
              }
            }}
            className="w-full flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-semibold text-t1 bg-red-600/20 hover:bg-red-600/40 border border-bad/30 hover:border-bad/60 rounded-lg transition">
            <LogOut size={15} /> {isAuditView ? 'Fechar consulta' : 'Sair da Bipagem'}
          </button>
        </div>
      </aside>

      {/* ── CENTER: cabeçalho + log no alto, produtos na largura toda ── */}
      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">

        <div className="flex flex-shrink-0 border-b border-line">

          {/* Cabeçalho de altura constante (min-h): o campo de leitura e o log não
              pulam entre "aguardando", saída, entrada e consulta. */}
          <div className="flex-1 min-w-0 flex flex-col gap-1.5 px-3.5 py-2 min-h-[234px] bg-surface/60">
            {displayOrder ? (
              <>
                {/* Etiquetas e botões numa linha; o nome embaixo usa a largura toda
                    (na entrada os botões espremiam o nome). */}
                <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0 flex items-center gap-2 flex-wrap">
                      <span className="text-[10px] font-mono text-t3 border border-line rounded-md px-1.5 py-0.5">NF {displayOrder.nf_number}</span>
                      {displayOrder.carrier && (
                        <span
                          className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold"
                          style={{ background: 'rgba(61,217,164,0.15)', color: 'rgb(var(--ok))', border: '1px solid rgba(61,217,164,0.30)' }}
                        >
                          🚚 {displayOrder.carrier}
                        </span>
                      )}
                      {displayOrder.seller && (
                        <span className="text-xs font-bold" style={{ color: 'rgb(var(--brand))' }}>{displayOrder.seller}</span>
                      )}
                    </div>
                  <div className="flex items-center justify-end gap-1.5 flex-wrap flex-shrink-0 max-w-[75%]">
                    {displayOrder.seller_id && (
                      <button
                        onClick={() => window.open(
                          `${(import.meta as any).env?.VITE_API_URL || 'http://localhost:8000'}/cadastros/sellers/${displayOrder.seller_id}/experience-file`,
                          '_blank'
                        )}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs border rounded-lg transition"
                        style={{ color: 'rgb(var(--brand))', borderColor: 'rgba(123,99,232,0.30)', background: 'rgba(123,99,232,0.10)' }}
                        title="Ver roteiro de experiência deste seller"
                      >
                        ✨ Experiência
                      </button>
                    )}
                    {isAuditView ? (
                      <button onClick={closeAudit}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-t3 border border-line hover:border-line-soft rounded-lg transition">
                        <X size={12} /> Fechar consulta
                      </button>
                    ) : (
                      <>
                        {/* Finalizar só existe na ENTRADA: é ele que dispara a
                            conferência e faz o estoque entrar pela contagem.
                            Fica sempre habilitado — a carga pode ter vindo
                            faltando muito e o operador precisa poder encerrar. */}
                        {isAdmin && isEntradaOrder && activeOrder && (
                          <button
                            onClick={() => handleOpenFromNf(activeOrder.id)}
                            disabled={finalizingEntry}
                            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-warn border border-warn/40 hover:border-warn rounded-lg transition disabled:opacity-50"
                            title="Admin: lança o estoque pela quantidade da NF, ignorando a bipagem"
                          >
                            Lançar tudo pela NF (sem bipar)
                          </button>
                        )}
                        {isEntradaOrder && scanPhase === 'product' && (
                          <button
                            onClick={handleOpenEntryConference}
                            disabled={finalizingEntry}
                            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-ok border border-ok/40 hover:border-ok bg-ok-soft rounded-lg transition disabled:opacity-50"
                            title="Conferir o que foi contado e lançar no estoque"
                          >
                            <CheckCircle size={12} /> {finalizingEntry ? 'Conferindo...' : 'Finalizar'}
                          </button>
                        )}
                        <button onClick={() => (needsBoxToInterrupt ? flashBoxAlert() : setShowInterruptDialog(true))}
                          className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-warn border border-warn/25 hover:border-warn/50 rounded-lg transition">
                          <Pause size={12} /> {isEntradaOrder ? 'Pausar' : 'Interromper'}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <h2 className="min-w-0 text-[19px] leading-tight font-black text-t1 truncate" title={displayOrder.customer_name}>
                    {displayOrder.customer_name}
                  </h2>
                  {/* Caixa da NF (N.A, sugerida ou escolhida) — só em SAÍDA aberta */}
                  {!isAuditView && showBoxBadge && (
                    <span
                      className={
                        'flex-shrink-0 inline-flex items-center gap-1 px-2.5 h-6 rounded-full text-[13px] font-bold whitespace-nowrap'
                        + (awaitingBox ? ' animate-pulse' : '')
                      }
                      style={
                        awaitingBox
                          ? { background: 'rgba(239,68,68,0.22)', color: 'rgb(var(--bad))', border: '1px solid rgba(239,68,68,0.55)' }
                          : (boxUsed || boxSuggested)
                            ? { background: 'rgba(123,99,232,0.18)', color: 'rgb(var(--brand))', border: '1px solid rgba(123,99,232,0.35)' }
                            : { background: 'rgba(239,68,68,0.15)', color: 'rgb(var(--bad))', border: '1px solid rgba(239,68,68,0.35)' }
                      }
                      title={awaitingBox
                        ? 'Caixa obrigatória — todos os itens já foram bipados, falta escolher a caixa para concluir a NF'
                        : 'Caixa sugerida pelo algoritmo — clique num botão para ajustar'}
                    >
                      📦 {boxSummary || boxSuggested || 'N.A'}
                    </span>
                  )}
                </div>

                {isAuditView && (
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-warn">
                    🔒 Consulta somente leitura — {displayOrder.status === 'interrupted' ? 'NF interrompida' : 'NF concluída'}, nada aqui altera o pedido ou o estoque
                  </div>
                )}

                {/* Progresso */}
                {(() => {
                  const remaining = displayOrder.items.reduce((sum, it) => sum + Math.max(0, it.quantity - it.scanned), 0);
                  return (
                    <div className="flex items-center gap-2.5 text-[11px] text-t3 whitespace-nowrap">
                      <span className={`font-bold uppercase tracking-wider ${remaining > 0 ? 'text-brand' : 'text-t4'}`}>
                        {remaining > 0
                          ? `${remaining} peça${remaining > 1 ? 's' : ''} restante${remaining > 1 ? 's' : ''}`
                          : 'Concluído'}
                      </span>
                      <div className="flex-1 bg-surface-2 rounded-full h-1.5">
                        {/* Clamp em 100%: na entrada o bipado pode passar do previsto
                            (excedente) e a barra vazaria do container. Os números reais
                            continuam visíveis ao lado. */}
                        <div className={`h-1.5 rounded-full transition-all ${displayOrder.status === 'completed' ? 'bg-green-500' : 'bg-blue-500'}`}
                          style={{ width: displayOrder.items_total > 0 ? `${Math.min(100, Math.round(displayOrder.items_scanned / displayOrder.items_total * 100))}%` : '0%' }} />
                      </div>
                      <span>{displayOrder.items_scanned} bipados de {displayOrder.items_total}</span>
                    </div>
                  );
                })()}

                {/* Caixas — só em SAÍDA (ver showBoxBadge). Não existem em modo consulta.
                    Padronizado: só botões da lista canônica, sem escrita manual.
                    Uma linha com as da Kiwkiw, outra com as próprias do seller. */}
                {!isAuditView && showBoxBadge && (
                  <div className="flex flex-col gap-1">
                    {[
                      CANONICAL_BOXES.filter(n => !(PROPRIO_BOXES as readonly string[]).includes(n)),
                      ownBoxRow,
                    ].map((row, rowIndex) => row.length === 0 ? null : (
                      <div key={rowIndex} className="flex items-center gap-1 flex-wrap">
                        {row.map(n => {
                          const isProprio = rowIndex === 1;
                          return (
                            <button
                              key={n}
                              onClick={() => handleBoxAdd(n)}
                              disabled={boxSaving}
                              title={(isProprio ? `${boxName(n) === n ? n : `${boxName(n)} (${n})`} — caixa/embalagem própria do seller` : `Caixa ${n}`) + ' — clique para adicionar (pode repetir)'}
                              className={
                                'h-7 flex items-center justify-center text-[13px] font-bold rounded-md border transition whitespace-nowrap '
                                + (n.length > 2 ? 'px-2.5 ' : 'w-7 ')
                                + (boxList.includes(n)
                                    ? (isProprio
                                        ? 'border-ok text-ok bg-ok-soft'
                                        : 'border-violet-400 text-brand bg-violet-500/20')
                                    : (isProprio
                                        ? 'border-ok/40 text-ok/80 hover:border-ok hover:text-ok'
                                        : 'border-line text-t3 hover:border-violet-400/50 hover:text-brand'))
                              }
                            >
                              {boxName(n)}
                            </button>
                          );
                        })}
                      </div>
                    ))}
                    {/* Caixas escolhidas: ✕ remove só aquela; "Limpar" zera (02/12/2026) */}
                    {boxList.length > 0 && (
                      <div className="flex items-center gap-1 flex-wrap">
                        {boxList.map((b, i) => (
                          <span
                            key={`${b}-${i}`}
                            className={'inline-flex items-center gap-1 pl-2 pr-1 h-6 rounded-md text-[12px] font-bold '
                              + ((PROPRIO_BOXES as readonly string[]).includes(b) ? 'bg-ok-soft text-ok' : 'bg-brand-soft text-brand')}
                          >
                            {(PROPRIO_BOXES as readonly string[]).includes(b) ? boxName(b) : `Caixa ${b}`}
                            <button
                              onClick={() => handleBoxRemove(i)}
                              disabled={boxSaving}
                              aria-label={`Remover caixa ${boxName(b)}`}
                              title="Remover esta caixa"
                              className="px-1 leading-none opacity-70 hover:opacity-100"
                            >✕</button>
                          </span>
                        ))}
                        <button
                          onClick={handleBoxClear}
                          disabled={boxSaving}
                          className="h-6 px-2 text-[11px] font-semibold text-t3 hover:text-bad rounded-md border border-line"
                        >Limpar caixas</button>
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div>
                <h2 className="text-xl font-black text-t3 mb-1">
                  {scanPhase === 'nfe' && activeOrder?.status === 'completed'
                    ? '✅ Pedido concluído!'
                    : 'Aguardando pedido...'}
                </h2>
                <p className="text-sm text-t4">
                  {scanPhase === 'nfe'
                    ? 'Escaneie a etiqueta física da NFe para abrir o próximo pedido'
                    : 'Finalize o pedido atual antes de abrir outro'}
                </p>
              </div>
            )}

            {/* Aviso + campo de leitura — ficam também na consulta, para o leitor
                não ler no vazio. */}
            <div className="flex items-stretch gap-2 mt-auto">
              <div
                className={`flex items-center gap-2 px-2.5 rounded-xl border flex-shrink-0 w-[220px] min-[1150px]:w-[320px] min-[1600px]:w-[430px] h-[60px] overflow-hidden transition-all ${feedbackBg[feedback.state]}`}
                title={feedback.state !== 'idle' ? `${feedback.title} — ${feedback.message}` : undefined}
              >
                {feedbackIcon[feedback.state]}
                <div className="flex-1 min-w-0">
                  {feedback.state !== 'idle' ? (
                    <>
                      <p className={`font-bold text-xs leading-tight ${feedbackTextColor[feedback.state]}`}>{feedback.title}</p>
                      <p className={`text-[11px] leading-[13px] line-clamp-3 ${feedback.state === 'error' ? 'text-red-100' : 'text-t2'}`}>{feedback.message}</p>
                    </>
                  ) : (
                    <p className="text-xs text-t4">
                      {scanPhase === 'nfe' ? 'Aguardando scan da NFe...' : 'Aguardando scan do produto...'}
                    </p>
                  )}
                </div>
              </div>

              {/* Quantidade — só na ENTRADA. Digita a quantidade da caixa e bipa
                  uma vez, em vez de bipar 1.000 peças iguais uma a uma. */}
              {showQtyField && (
                <div className="relative w-28 flex-shrink-0 flex">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[10px] font-bold text-ok/70 pointer-events-none">
                    QTD
                  </span>
                  <input
                    ref={qtyRef}
                    type="number"
                    min={1}
                    max={MAX_SCAN_QTY}
                    step={1}
                    value={qtyInput}
                    onChange={e => setQtyInput(e.target.value)}
                    onKeyDown={handleQtyKeyDown}
                    onFocus={e => e.target.select()}
                    disabled={scanning}
                    title="Quantidade deste bipe. Enter volta para o código de barras."
                    className="w-full bg-emerald-500/10 border border-ok/30 rounded-xl pl-11 pr-2 text-base font-bold text-right text-t1 outline-none focus:ring-2 focus:ring-emerald-500 focus:border-ok transition disabled:opacity-40"
                    autoComplete="off"
                  />
                </div>
              )}
              <div className="flex-1 min-w-0 relative flex">
                {scanPhase === 'nfe'
                  ? <KeyRound size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-warn/60" />
                  : <ScanLine size={15} className={`absolute left-3 top-1/2 -translate-y-1/2 ${scanning ? 'text-ok animate-pulse' : 'text-t4'}`} />
                }
                <input
                  ref={inputRef}
                  type="text"
                  value={barcodeInput}
                  onChange={e => setBarcodeInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  onBlur={handleScanInputBlur}
                  disabled={scanning}
                  placeholder={
                    scanPhase === 'nfe'
                      ? 'Escaneie a chave da NFe (etiqueta física)...'
                      : activeOrder?.status === 'completed'
                      ? 'Pedido concluído — escaneie a próxima NFe'
                      : 'Escaneie o código de barras do produto...'
                  }
                  className="w-full bg-surface-2 border border-line rounded-xl pl-9 pr-3 py-2.5 text-base text-t1 placeholder-t5 outline-none focus:ring-2 focus:ring-violet-500 focus:border-violet-500 transition disabled:opacity-40"
                  autoComplete="off"
                  autoFocus
                />
              </div>
              <button
                onClick={() => handleScan(barcodeInput)}
                disabled={scanning || !barcodeInput.trim()}
                className="px-5 flex-shrink-0 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-bold rounded-xl transition flex items-center gap-2"
              >
                {scanning
                  ? <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  : <ScanLine size={16} />}
                {scanPhase === 'nfe' ? 'Abrir' : 'Bipar'}
              </button>
            </div>
          </div>

          {/* ── Log: termina na altura do botão Bipar ──────── */}
          <aside className="relative flex-shrink-0 w-[270px] min-[1150px]:w-[300px] min-[1600px]:w-[430px] bg-surface border-l border-line-soft">
            {/* absolute: o log nunca estica o cabeçalho, só rola por dentro */}
            <div className="absolute inset-0 flex flex-col">
              <div className="flex items-center gap-1.5 px-2.5 py-1.5 flex-shrink-0">
                <ClipboardList size={12} className="text-t4" />
                <p className="text-[10px] font-semibold text-t4 uppercase tracking-widest">Log da sessão</p>
              </div>
              <div className="flex-1 overflow-y-auto px-1.5 pb-1">
                {(scanLogs as ScanLog[]).length === 0 ? (
                  <p className="text-[10px] text-t5 text-center mt-6 px-2">Nenhuma bipagem ainda nesta sessão.</p>
                ) : (
                  <table className="w-full table-fixed border-collapse text-[10px]">
                    <colgroup>
                      <col className="w-[58px]" />
                      <col />
                      <col className="w-[72px]" />
                      <col className="w-[58px]" />
                    </colgroup>
                    <thead>
                      <tr className="text-left text-[9px] uppercase text-t4">
                        {['Hora', 'SKU', 'NF', 'Quem'].map(h => (
                          <th key={h} className="sticky top-0 bg-surface font-semibold text-left px-1 pb-0.5">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {(scanLogs as ScanLog[]).map(log => (
                        <Fragment key={log.id}>
                          <tr className={`border-t border-line-soft ${log.is_error ? 'bg-bad-soft' : ''}`}>
                            <td className="px-1 py-[3px] text-t3 whitespace-nowrap">{log.timestamp}</td>
                            <td className={`px-1 py-[3px] font-mono font-bold truncate ${log.is_error ? 'text-bad' : 'text-ok'}`} title={log.sku}>
                              {log.is_error ? '✗' : '✓'} {log.sku}
                            </td>
                            <td className="px-1 py-[3px] text-t3 truncate" title={log.order_nf}>{log.order_nf}</td>
                            <td className="px-1 py-[3px] text-t3 truncate" title={log.operator_name}>
                              {(log.operator_name || '').split(' ')[0]}
                            </td>
                          </tr>
                          {log.is_error && log.error_message && (
                            <tr className="bg-bad-soft">
                              <td />
                              <td colSpan={3} className="px-1 pb-[3px] text-bad leading-tight break-words">{log.error_message}</td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </aside>
        </div>

        {/* ── Produtos ─────────────────────────────────────── */}
        <div ref={itemsRef} className="flex-1 overflow-y-auto p-3">
          {displayOrder ? (() => {
            const entrada = displayOrder.file_type === 'entrada';
            // Vira quadrinho o que falta bipar e, na entrada, o que chegou a mais.
            const asCard = (it: SessionOrderItem) =>
              it.scanned < it.quantity || (entrada && it.scanned > it.quantity);
            // Ordem: sobra no topo, depois o que já foi começado, depois o resto.
            const rank = (it: SessionOrderItem) =>
              it.scanned > it.quantity ? 0 : it.scanned > 0 ? 1 : 2;
            const cards = displayOrder.items.filter(asCard).sort((a, b) => rank(a) - rank(b));
            const lines = displayOrder.items.filter(it => !asCard(it));
            const firstPending = cards.find(it => it.scanned < it.quantity);
            // Consulta é só visualização: sem o menu que cadastra/edita produto.
            const rightClick = (item: SessionOrderItem) =>
              isAuditView ? undefined : (e: React.MouseEvent) => handleItemRightClick(e, item);

            return (
              <>
                <div className="grid grid-cols-2 min-[1150px]:grid-cols-3 min-[1600px]:grid-cols-4 gap-1.5">
                  {cards.map(item => (
                    <ItemCard
                      key={item.sku}
                      item={item}
                      isFlashing={item.sku === flashedSku}
                      isFirst={item === firstPending}
                      expiry={expiryAllocs?.[item.sku]}
                      onRightClick={rightClick(item)}
                    />
                  ))}
                </div>
                {lines.length > 0 && (
                  <div className="flex flex-col gap-1 mt-1.5">
                    {lines.map(item => (
                      <DoneLine
                        key={item.sku}
                        item={item}
                        isFlashing={item.sku === flashedSku}
                        onRightClick={rightClick(item)}
                      />
                    ))}
                  </div>
                )}
              </>
            );
          })() : (
            <div className="flex items-center justify-center h-full">
              <div className="text-center">
                <KeyRound size={48} className="text-t5 mx-auto mb-3" />
                <p className="text-t5 text-sm font-medium">Escaneie a etiqueta NFe para começar</p>
                <p className="text-t5 text-xs mt-1">O código está na etiqueta física do pedido</p>
              </div>
            </div>
          )}
        </div>
      </main>

      {/* ── Interrupt dialog ─────────────────────────────── */}
      {/* SAÍDA (16/10/2026): motivo da lista; ENTRADA: Pausar com texto livre opcional */}
      {showInterruptDialog && activeOrder && !isEntradaOrder && (
        <InterruptReasonModal
          title="Interromper Pedido"
          subtitle={`NF ${activeOrder.nf_number} · ${activeOrder.customer_name}`}
          items={activeOrder.items}
          confirmLabel="Interromper"
          submitting={interruptSubmitting}
          onCancel={() => setShowInterruptDialog(false)}
          onConfirm={handleInterrupt}
        />
      )}
      {showInterruptDialog && activeOrder && isEntradaOrder && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-warn/30 rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-orange-500/20 rounded-full flex items-center justify-center flex-shrink-0">
                <Pause size={20} className="text-warn" />
              </div>
              <div>
                <h3 className="text-base font-bold text-t1">Pausar Conferência</h3>
                <p className="text-xs text-t4">NF {activeOrder.nf_number} · {activeOrder.customer_name}</p>
              </div>
            </div>
            <p className="text-sm text-t3 mb-3">
              A contagem fica salva e a NF continua EM ABERTO — é só bipar a chave dela de novo para continuar de onde parou. O estoque só entra quando você Finalizar. Informe o motivo (opcional):
            </p>
            <textarea
              value={interruptReason}
              onChange={e => setInterruptReason(e.target.value)}
              maxLength={INTERRUPT_REASON_MAX}
              placeholder="Ex: continua amanhã, faltou espaço na bancada..."
              rows={3}
              className="w-full bg-surface-2 border border-line rounded-xl px-3 py-2 text-sm text-t1 placeholder-t5 outline-none focus:ring-2 focus:ring-orange-500 resize-none"
            />
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => { setShowInterruptDialog(false); setInterruptReason(''); }}
                className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition"
              >
                Cancelar
              </button>
              <button
                onClick={() => handleInterrupt()}
                className="flex-1 py-2.5 text-sm font-semibold text-warn border border-warn/40 rounded-xl hover:bg-orange-500/10 transition"
              >
                Pausar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Conferência final da ENTRADA (24/08/2026) ─────────
          Passo 1 de 2: nada foi gravado ainda. Fechar aqui devolve o operador
          à bipagem exatamente de onde parou. Só o botão de confirmar lança o
          estoque — pela quantidade CONTADA, não pela da NF. */}
      {entryConference && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-3xl flex flex-col max-h-[90vh]">
            <div className="p-6 pb-4 border-b border-line">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-ok-soft rounded-full flex items-center justify-center flex-shrink-0">
                  <ClipboardList size={20} className="text-ok" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-t1">Conferência de Entrada</h3>
                  <p className="text-xs text-t4">
                    NF {entryConference.nf_number} · {confTotalCounted} contados de {entryConference.total_expected} previstos
                  </p>
                </div>
              </div>
              {entryConference.from_nf ? (
                <div className="mt-3">
                  <p className="text-sm text-warn bg-orange-500/10 border border-warn/25 rounded-xl px-3 py-2">
                    ⚠️ Lançamento SEM bipagem: o estoque entra pela quantidade da <strong>NF</strong> e
                    tudo o que já foi bipado é <strong>ignorado</strong> (coluna "Bipado"). Ação de administrador,
                    registrada na auditoria.
                  </p>
                  <label className="block text-xs text-t4 mt-3">
                    Motivo (obrigatório)
                    <input
                      type="text"
                      value={fromNfReason}
                      maxLength={300}
                      onChange={e => setFromNfReason(e.target.value)}
                      placeholder="Ex.: mercadoria conferida fora do sistema"
                      className="block w-full mt-1 bg-surface border border-line rounded-lg px-2 py-1.5 text-sm text-t1"
                    />
                    <span className="block text-right text-[10px] text-t5">{fromNfReason.length}/300</span>
                  </label>
                </div>
              ) : confDivergent.length > 0 ? (
                <p className="mt-3 text-sm text-warn bg-orange-500/10 border border-warn/25 rounded-xl px-3 py-2">
                  ⚠️ {confDivergent.length} SKU com quantidade diferente da NF.
                  Ao confirmar, o estoque entra pelo que foi <strong>contado</strong> e cada
                  divergência fica registrada com observação no relatório de Estoque.
                </p>
              ) : (
                <p className="mt-3 text-sm text-ok bg-ok-soft border border-ok/25 rounded-xl px-3 py-2">
                  ✅ Tudo bateu com a NF. Ao confirmar, o estoque entra e a NF é concluída.
                </p>
              )}
            </div>

            <div className="overflow-y-auto flex-1 px-6 py-3">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-surface">
                  <tr className="text-t4 text-xs border-b border-line">
                    <th className="text-left font-medium py-2">SKU / Produto</th>
                    <th className="text-right font-medium py-2 w-24">NF</th>
                    {entryConference.from_nf && (
                      <th className="text-right font-medium py-2 w-24">Bipado</th>
                    )}
                    <th className="text-right font-medium py-2 w-24">{entryConference.from_nf ? 'Lança' : 'Contado'}</th>
                    <th className="text-right font-medium py-2 w-28">Diferença</th>
                    <th className="text-right font-medium py-2 w-20"></th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    ...(confDivergent.length > 0 ? [{ divider: `Com diferença (${confDivergent.length})`, key: 'd1' }] : []),
                    ...confDivergent,
                    ...(confMatched.length > 0 ? [{ divider: `Bateram com a NF (${confMatched.length})`, key: 'd2' }] : []),
                    ...confMatched,
                  ].map((row: any) => {
                    if (row.divider) {
                      return (
                        <tr key={row.key}>
                          <td colSpan={5} className="pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-t4">
                            {row.divider}
                          </td>
                        </tr>
                      );
                    }
                    const ln = row;
                    const ok = ln.status === 'ok';
                    const isEditing = editingSku?.sku === ln.sku;
                    return (
                      <Fragment key={ln.sku}>
                        <tr className={`border-b border-line/50 ${ok ? '' : 'bg-orange-500/10'}`}>
                          <td className="py-2 pr-2">
                            <div className={`font-mono text-xs ${ok ? 'text-t2' : 'text-warn font-semibold'}`}>{ln.sku}</div>
                            <div className="text-xs text-t4 truncate max-w-md">{ln.product_name}</div>
                          </td>
                          <td className="text-right py-2 text-t3">{ln.expected}</td>
                          {entryConference.from_nf && (
                            <td className={`text-right py-2 ${(ln.scanned ?? 0) > 0 ? 'text-warn' : 'text-t4'}`}>
                              {ln.scanned ?? 0}
                            </td>
                          )}
                          <td className={`text-right py-2 font-semibold ${ok ? 'text-t2' : 'text-warn'}`}>
                            {ln.counted}
                            {ln.edited && (
                              <div className="text-[10px] font-normal text-t4">editado (bipado: {ln.originalCounted})</div>
                            )}
                          </td>
                          <td className="text-right py-2">
                            {ok ? (
                              <span className="text-ok text-xs">OK</span>
                            ) : (
                              <span className="text-warn font-semibold">
                                {ln.diff > 0 ? `+${ln.diff}` : ln.diff}
                              </span>
                            )}
                          </td>
                          <td className="text-right py-2">
                            {!entryConference.from_nf && (
                              <button
                                onClick={() => (isEditing ? setEditingSku(null) : startEditSku(ln.sku, ln.counted))}
                                disabled={finalizingEntry}
                                className="text-xs text-t3 border border-line rounded-lg px-2 py-1 hover:bg-surface-2 transition disabled:opacity-50"
                              >
                                {isEditing ? 'Cancelar' : 'Editar'}
                              </button>
                            )}
                          </td>
                        </tr>
                        {isEditing && editingSku && (
                          <tr className="border-b border-line/50 bg-surface-2">
                            <td colSpan={5} className="p-3">
                              <p className="text-xs text-t3 mb-2">
                                Corrigir a quantidade <strong>contada</strong> do SKU {ln.sku}. Os bipes
                                originais não são apagados; a correção fica registrada com o motivo.
                              </p>
                              <div className="flex flex-wrap gap-2 items-end">
                                <label className="text-xs text-t4">
                                  Nova quantidade
                                  <input
                                    type="number"
                                    min={0}
                                    value={editingSku.value}
                                    onChange={e => setEditingSku({ ...editingSku, value: e.target.value })}
                                    className="block w-28 mt-1 bg-surface border border-line rounded-lg px-2 py-1.5 text-sm text-t1"
                                  />
                                </label>
                                <label className="text-xs text-t4 flex-1 min-w-[200px]">
                                  Motivo (obrigatório)
                                  <input
                                    type="text"
                                    value={editingSku.reason}
                                    onChange={e => setEditingSku({ ...editingSku, reason: e.target.value })}
                                    placeholder="Ex.: bipei duas vezes sem querer"
                                    className="block w-full mt-1 bg-surface border border-line rounded-lg px-2 py-1.5 text-sm text-t1"
                                  />
                                </label>
                                <button
                                  onClick={requestEditConfirm}
                                  className="px-3 py-1.5 text-sm font-semibold text-t1 border border-line rounded-lg hover:bg-surface transition"
                                >
                                  Salvar correção
                                </button>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="p-6 pt-4 border-t border-line flex gap-2">
              <button
                onClick={() => {
                  setEntryConference(null);
                  setEntryEdits({});
                  setEditingSku(null);
                  setEditConfirm(null);
                  setFromNfReason('');
                  setTimeout(() => inputRef.current?.focus(), 50);
                }}
                disabled={finalizingEntry}
                className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition disabled:opacity-50"
              >
                {entryConference.from_nf ? 'Cancelar' : 'Voltar e continuar contando'}
              </button>
              <button
                onClick={handleConfirmEntryFinalize}
                disabled={finalizingEntry || (!!entryConference.from_nf && !fromNfReason.trim())}
                className="flex-1 py-2.5 text-sm font-semibold text-ok border border-ok/40 bg-ok-soft rounded-xl hover:bg-green-500/15 transition disabled:opacity-50"
              >
                {finalizingEntry ? 'Lançando...' : 'Confirmar e lançar no estoque'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── "Tem certeza?" da correção de contagem na conferência ── */}
      {entryConference && editConfirm && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-[60] p-4">
          <div className="bg-surface border border-warn/30 rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <h3 className="text-base font-bold text-t1 mb-2">Confirmar correção?</h3>
            <p className="text-sm text-t3 mb-1">
              <span className="font-mono text-xs">{editConfirm.sku}</span> — {editConfirm.name}
            </p>
            <p className="text-sm text-t1 mb-1">
              Contagem: <strong>{editConfirm.from}</strong> → <strong>{editConfirm.to}</strong>
            </p>
            <p className="text-sm text-t3 mb-3">Motivo: {editConfirm.reason}</p>
            <p className="text-xs text-t4 mb-4">
              O estoque entrará com a quantidade corrigida ao confirmar a conferência, e a correção
              ficará registrada na auditoria.
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => setEditConfirm(null)}
                className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition"
              >
                Voltar
              </button>
              <button
                onClick={applyEdit}
                className="flex-1 py-2.5 text-sm font-semibold text-warn border border-warn/40 bg-orange-500/10 rounded-xl hover:bg-orange-500/20 transition"
              >
                Sim, corrigir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Inativar NF dialog (admin) ──────────────────────── */}
      {deactivateTarget && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-bad/30 rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-red-500/20 rounded-full flex items-center justify-center flex-shrink-0">
                <Ban size={20} className="text-bad" />
              </div>
              <div>
                <h3 className="text-base font-bold text-t1">Inativar NF</h3>
                <p className="text-xs text-t4">NF {deactivateTarget.nf_number} · {deactivateTarget.customer_name}</p>
              </div>
            </div>
            <p className="text-sm text-t3 mb-3">
              A NF some da operação (Pedidos, Manuseios, Dashboard) e só volta se você mesmo reativar. Informe o motivo:
            </p>
            <textarea
              value={deactivateReason}
              onChange={e => setDeactivateReason(e.target.value)}
              placeholder="Ex: NF errada, duplicidade, pedido cancelado pelo cliente..."
              rows={3}
              autoFocus
              className="w-full bg-surface-2 border border-line rounded-xl px-3 py-2 text-sm text-t1 placeholder-t5 outline-none focus:ring-2 focus:ring-red-500 resize-none"
            />
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => { setDeactivateTarget(null); setDeactivateReason(''); }}
                disabled={deactivating}
                className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition disabled:opacity-40"
              >
                Cancelar
              </button>
              <button
                onClick={handleDeactivateOrder}
                disabled={deactivating || !deactivateReason.trim()}
                className="flex-1 py-2.5 text-sm font-semibold text-bad border border-bad/40 rounded-xl hover:bg-red-500/10 transition disabled:opacity-40"
              >
                {deactivating ? 'Inativando...' : 'Inativar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Exit confirmation dialog ─────────────────────── */}
      {/* SAÍDA (16/10/2026): motivo da lista; ENTRADA: Pausar e Sair com texto livre opcional */}
      {showExitDialog && activeOrder && !isEntradaOrder && (
        <InterruptReasonModal
          title="Sair da Bipagem"
          subtitle={`NF ${activeOrder.nf_number} · ao sair, o pedido será interrompido`}
          items={activeOrder.items}
          confirmLabel="Interromper e Sair"
          submitting={interruptSubmitting}
          onCancel={() => { setShowExitDialog(false); setExitReason(''); inputRef.current?.focus(); }}
          onConfirm={handleConfirmExit}
        />
      )}
      {showExitDialog && isEntradaOrder && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-bad/30 rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-red-500/20 rounded-full flex items-center justify-center flex-shrink-0">
                <LogOut size={20} className="text-bad" />
              </div>
              <div>
                <h3 className="text-base font-bold text-t1">Sair da Bipagem</h3>
                {activeOrder && (
                  <p className="text-xs text-t4">NF {activeOrder.nf_number} está em aberto</p>
                )}
              </div>
            </div>
            <p className="text-sm text-t3 mb-3">
              Há uma conferência em andamento. Ao sair, ela será <span className="text-warn font-semibold">pausada</span> — a contagem fica salva e a NF continua em aberto. Informe o motivo:
            </p>
            <textarea
              value={exitReason}
              onChange={e => setExitReason(e.target.value)}
              maxLength={INTERRUPT_REASON_MAX}
              placeholder="Ex: fim de turno, problema operacional, retorno depois..."
              rows={3}
              className="w-full bg-surface-2 border border-line rounded-xl px-3 py-2 text-sm text-t1 placeholder-t5 outline-none focus:ring-2 focus:ring-red-500 resize-none"
              autoFocus
            />
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => { setShowExitDialog(false); setExitReason(''); inputRef.current?.focus(); }}
                className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition"
              >
                Cancelar
              </button>
              <button
                onClick={() => handleConfirmExit()}
                className="flex-1 py-2.5 text-sm font-semibold text-bad border border-bad/40 rounded-xl hover:bg-red-500/10 transition"
              >
                Pausar e Sair
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Modal de produto inline (right-click) ─────────── */}
      {productModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-sm p-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-base font-bold text-t1">
                  {productModal.mode === 'create'
                    ? 'Cadastrar Produto'
                    : productModal.item.barcode_seller
                    ? 'Detalhes do Produto'
                    : 'Atualizar Código de Barras'}
                </h3>
                <p className="text-xs text-t4 mt-0.5">{productModal.seller_name}</p>
              </div>
              <button onClick={() => { setProductModal(null); setTimeout(() => inputRef.current?.focus(), 50); }} className="text-t4 hover:text-t2">✕</button>
            </div>

            <div className="space-y-3">
              {/* SKU — read-only */}
              <div>
                <label className="block text-xs text-t4 mb-1">SKU</label>
                <p className="text-sm font-mono text-t2 bg-surface-2 rounded-lg px-3 py-2">
                  {productModal.item.sku}
                </p>
              </div>

              {/* Nome */}
              <div>
                <label className="block text-xs text-t4 mb-1">Nome</label>
                <input
                  value={productForm.name}
                  onChange={e => setProductForm(f => ({ ...f, name: e.target.value }))}
                  className="w-full bg-surface-2 border border-line rounded-lg px-3 py-2 text-sm text-t1 placeholder-t5 outline-none focus:ring-2 focus:ring-violet-500"
                  readOnly={productModal.mode === 'view' && !!productModal.item.barcode_seller && !!productModal.product_id}
                />
              </div>

              {/* Cód. Barras Seller */}
              <div>
                <label className="block text-xs text-t4 mb-1">
                  Cód. Barras {productModal.mode === 'create' && <span className="text-bad">*</span>}
                </label>
                <input
                  value={productForm.barcode_seller}
                  onChange={e => setProductForm(f => ({ ...f, barcode_seller: e.target.value }))}
                  placeholder="Ex: 7898996051716"
                  className="w-full bg-surface-2 border border-line rounded-lg px-3 py-2 text-sm text-t1 font-mono placeholder-t5 outline-none focus:ring-2 focus:ring-violet-500"
                  autoFocus
                />
              </div>

              {/* Caixa */}
              <div>
                <label className="block text-xs text-t4 mb-1">Tipo de Caixa</label>
                <input
                  value={productForm.box_type}
                  onChange={e => setProductForm(f => ({ ...f, box_type: e.target.value }))}
                  placeholder="Ex: Caixa1"
                  className="w-full bg-surface-2 border border-line rounded-lg px-3 py-2 text-sm text-t1 placeholder-t5 outline-none focus:ring-2 focus:ring-violet-500"
                />
              </div>
            </div>

            <div className="flex gap-2 mt-5">
              <button
                onClick={() => { setProductModal(null); setTimeout(() => inputRef.current?.focus(), 50); }}
                className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition"
              >
                Cancelar
              </button>
              <button
                onClick={handleSaveProductInline}
                disabled={savingProduct}
                className="flex-1 py-2.5 text-sm font-semibold text-t1 bg-violet-600 hover:bg-violet-500 rounded-xl transition disabled:opacity-50"
              >
                {savingProduct ? 'Salvando...' : 'Salvar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Context menu (right-click no item) ──────────── */}
      {contextMenu && (
        <div
          className="fixed z-50 bg-surface-2 border border-line rounded-xl shadow-2xl py-1 min-w-[220px]"
          style={{ left: Math.min(contextMenu.x, window.innerWidth - 240), top: Math.min(contextMenu.y, window.innerHeight - 120) }}
          onClick={e => e.stopPropagation()}
        >
          <div className="px-3 py-2 border-b border-line mb-1">
            <p className="text-xs font-mono text-t4 truncate">{contextMenu.item.sku}</p>
            <p className="text-xs text-t2 font-medium truncate">{contextMenu.item.product_name}</p>
          </div>
          {contextMenu.item.product_id === null ? (
            <button
              className="w-full text-left px-4 py-2.5 text-sm text-t1 hover:bg-surface-2 flex items-center gap-2.5 transition"
              onClick={() => {
                setProductModal({
                  mode: 'create',
                  item: contextMenu.item,
                  seller_id: activeOrder?.seller_id ?? null,
                  seller_name: activeOrder?.seller ?? '',
                  product_id: null,
                });
                setProductForm({
                  name: contextMenu.item.product_name,
                  barcode_seller: '',
                  box_type: '',
                  unit_value: 0,
                });
                setContextMenu(null);
              }}
            >
              <Plus size={14} className="text-ok flex-shrink-0" />
              <span>Cadastrar produto</span>
            </button>
          ) : (
            <button
              className="w-full text-left px-4 py-2.5 text-sm text-t1 hover:bg-surface-2 flex items-center gap-2.5 transition"
              onClick={() => {
                setProductModal({
                  mode: 'view',
                  item: contextMenu.item,
                  seller_id: activeOrder?.seller_id ?? null,
                  seller_name: activeOrder?.seller ?? '',
                  product_id: contextMenu.item.product_id ?? null,
                });
                setProductForm({
                  name: contextMenu.item.product_name,
                  barcode_seller: contextMenu.item.barcode_seller ?? '',
                  box_type: '',
                  unit_value: 0,
                });
                setContextMenu(null);
              }}
            >
              <Package size={14} className="text-info flex-shrink-0" />
              <span>Ver detalhes do produto</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
