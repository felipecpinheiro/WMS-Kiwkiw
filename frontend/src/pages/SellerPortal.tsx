/**
 * WMS Kiwkiw - Portal do Seller
 * Sidebar lateral, tabela de estoque com sort + modal de detalhe por SKU,
 * aba de Movimentações e aba de Pedidos.
 */

import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useQuery } from 'react-query';
import { useNavigate } from 'react-router-dom';
import {
  Package, TrendingDown, CheckCircle, Clock, LogOut,
  Search, Download, ClipboardList, Warehouse,
  ChevronUp, ChevronDown, ChevronsUpDown, X,
  BarChart2, List, CalendarDays, KeyRound, SlidersHorizontal, Receipt,
  LayoutDashboard, PackagePlus, FileSpreadsheet, Truck, CalendarClock,
} from 'lucide-react';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer,
  CartesianGrid, Legend,
} from 'recharts';
import { dashboardApi, inventoryApi, authApi, expiryApi } from '../api';
import SellerFinanceTab from './SellerFinance';
import SellerDashboardTab from './SellerDashboard';
import SellerSuppliesTab from './SellerSupplies';
import SellerExpiryTab from './SellerExpiry';
import SellerInboundTab from './SellerInbound';
import ValuesSheetModal, { fmtBRL } from '../components/ValuesSheetModal';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import toast from 'react-hot-toast';
import { todayBrasiliaStr } from '../timezone';
import { useIsMobile } from '../hooks/useIsMobile';
import { useChartColors } from '../hooks/useChartColors';
import BottomSheet from '../components/BottomSheet';
import ThemeToggle from '../components/ThemeToggle';
import PeriodFilter from '../components/PeriodFilter';
import StockPeriodFilter, {
  periodBalanceDate, periodLabel, periodParam, type StockPeriod,
} from '../components/StockPeriodFilter';
import ExpiryLoginModal from '../components/ExpiryLoginModal';
import Logo from '../components/Logo';
import FulfillmentLoader from '../components/FulfillmentLoader';
import { useDelayedLoading } from '../hooks/useDelayedLoading';

// Hora Bipagem (17/12/2026): "dd/mm HH:MM" cortado do texto ISO do servidor
// (já em Brasília) — nunca passa por `new Date`, que mudaria o fuso. Vazio = traço.
function fmtBip(iso?: string | null): string {
  if (!iso || iso.length < 16) return '—';
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)} ${iso.slice(11, 16)}`;
}

// ─── Tipos ────────────────────────────────────────────────────────────────────

type Tab = 'dashboard' | 'orders' | 'stock' | 'unscanned' | 'finance' | 'supplies' | 'inbound';
type StockView = 'pos' | 'mov' | 'ven';
type StockSubTab = 'position' | 'chart';
type SortDir = 'asc' | 'desc' | null;
interface SortState { col: string; dir: SortDir }

// ─── Configurações ────────────────────────────────────────────────────────────

// Mesma nomenclatura da tela interna de Pedidos (17/09/2026) — antes o Portal
// usava palavras próprias ("Separação do Produto", "Em Preparação") que não
// batiam com o resto do site.
const STATUS_CONFIG: Record<string, { label: string; cls: string }> = {
  pending:     { label: 'Em separação',      cls: 'bg-surface-2 text-t3 border border-line' },
  validated:   { label: 'Em separação',      cls: 'bg-info-soft text-info' },
  separating:  { label: 'Em separação',      cls: 'bg-info-soft text-info' },
  scanning:    { label: 'Em separação',      cls: 'bg-info-soft text-info' },
  completed:   { label: 'Concluído',         cls: 'bg-ok-soft text-ok' },
  interrupted: { label: 'Interrompido',      cls: 'bg-warn-soft text-warn' },
  cancelled:   { label: 'Cancelado',         cls: 'bg-bad-soft text-bad' },
};

// Filtro "Não Concluídos" — mesma definição do KPI "Em separação" da sidebar:
// tudo que não é concluído nem interrompido (interrompida conta como feita,
// 18/11/2026). Valor de filtro que não colide com nenhum status real.
const STATUS_FILTER_NOT_COMPLETED = '__NAO_CONCLUIDOS__';

// ─── Opções de ordenação / filtro do Estoque ──────────────────────────────────

const STOCK_SORT_OPTIONS: { value: string; label: string; col: string; dir: SortDir }[] = [
  { value: 'default',    label: 'Padrão (SKU)',              col: '',                    dir: null   },
  { value: 'produto',    label: 'Produto (A–Z)',             col: 'product_name',        dir: 'asc'  },
  { value: 'saldo_desc', label: 'Saldo (maior → menor)',     col: 'current_stock',       dir: 'desc' },
  { value: 'saldo_asc',  label: 'Saldo (menor → maior)',     col: 'current_stock',       dir: 'asc'  },
  { value: 'giro_desc',  label: 'Giro (maior → menor)',      col: 'avg_daily_sales_60d', dir: 'desc' },
  { value: 'giro_asc',   label: 'Giro (menor → maior)',      col: 'avg_daily_sales_60d', dir: 'asc'  },
  { value: 'previsao',   label: 'Previsão (mais urgente)',   col: 'days_remaining',      dir: 'asc'  },
  { value: 'entradas',   label: 'Entradas (maior)',          col: 'total_in',            dir: 'desc' },
  { value: 'saidas',     label: 'Saídas (maior)',            col: 'total_out',           dir: 'desc' },
  { value: 'vun_desc',   label: 'Valor Un (maior → menor)',  col: 'seller_unit_value',   dir: 'desc' },
  { value: 'vun_asc',    label: 'Valor Un (menor → maior)',  col: 'seller_unit_value',   dir: 'asc'  },
  { value: 'vtot_desc',  label: 'Valor Total (maior → menor)', col: 'total_value',       dir: 'desc' },
  { value: 'vtot_asc',   label: 'Valor Total (menor → maior)', col: 'total_value',       dir: 'asc'  },
];

// ─── Valor Un editável (inline) ───────────────────────────────────────────────
// Salva ao sair do campo / Enter; Esc cancela. Campo vazio apaga o valor.
// Aceita vírgula e ponto, até 2 casas. O servidor revalida tudo.

const fmtInput = (v: number | null | undefined) =>
  v == null ? '' : v.toFixed(2).replace('.', ',');

function UnitValueCell({ sku, value, onSaved, compact }: {
  sku: string; value: number | null; onSaved: () => void; compact?: boolean;
}) {
  const [draft, setDraft] = useState(fmtInput(value));
  const [saving, setSaving] = useState(false);
  const skipRef = useRef(false);

  useEffect(() => { setDraft(fmtInput(value)); }, [value]);

  const commit = async () => {
    if (skipRef.current) { skipRef.current = false; return; }
    const txt = draft.replace(/^R\$\s*/i, '').replace(/\s/g, '');
    if (txt === fmtInput(value)) return;
    if (txt !== '' && !/^\d+([.,]\d{0,2})?$/.test(txt)) {
      toast.error(/^\d+[.,]\d{3,}$/.test(txt)
        ? 'Use no máximo 2 casas decimais' : 'Valor inválido — use números, ex.: 12,50');
      setDraft(fmtInput(value));
      return;
    }
    setSaving(true);
    try {
      await inventoryApi.setSkuValue(sku, txt === '' ? null : txt);
      toast.success(txt === '' ? `Valor de ${sku} removido` : `Valor de ${sku} salvo`);
      onSaved();
    } catch (err: any) {
      const d = err?.response?.data?.detail;
      toast.error(typeof d === 'string' ? d : 'Não foi possível salvar o valor');
      setDraft(fmtInput(value));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-center justify-end gap-1" onClick={e => e.stopPropagation()}>
      <span className="text-[11px] text-t4">R$</span>
      <input
        value={draft}
        disabled={saving}
        inputMode="decimal"
        placeholder="—"
        aria-label={`Valor unitário de ${sku}`}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') {
            skipRef.current = true;
            setDraft(fmtInput(value));
            (e.target as HTMLInputElement).blur();
          }
        }}
        className={`${compact ? 'w-20' : 'w-[76px]'} text-right tabular-nums border border-line rounded-md px-1.5 py-1 text-sm bg-surface-2 text-t1 outline-none focus:ring-2 focus:ring-violet-500 disabled:opacity-60`}
      />
    </div>
  );
}

// Giro é o critério único de nível (17/09/2026): não usar `level` (quantidade).
const STOCK_FORECASTS = ['Sem Produto', 'Baixo', 'Médio', 'Alto', 'Sem Saídas 60d'];

// ─── Chip de filtro ───────────────────────────────────────────────────────────

function Chip({ active, onClick, children }: {
  active: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition whitespace-nowrap
        ${active
          ? 'bg-violet-600 border-violet-500 text-white'
          : 'bg-surface-2 border-line text-t3 hover:text-t1 hover:border-line-strong'}`}
    >
      {children}
    </button>
  );
}

// ─── Header de coluna com sort ────────────────────────────────────────────────

function SortTh({
  label, col, sort, onSort, align = 'left', width,
}: {
  label: string; col: string; sort: SortState;
  onSort: (col: string) => void;
  align?: 'left' | 'right' | 'center';
  width?: string;
}) {
  const active = sort.col === col;
  const justifyMap = { left: 'justify-start', right: 'justify-end', center: 'justify-center' };
  const textMap    = { left: 'text-left',      right: 'text-right',  center: 'text-center' };
  return (
    <th
      className={`text-[11px] font-semibold uppercase tracking-wide py-2.5 px-3 cursor-pointer select-none
        hover:text-t2 transition whitespace-nowrap ${textMap[align]}
        ${active ? 'text-violet-300' : 'text-t3'}`}
      style={width ? { width } : undefined}
      onClick={() => onSort(col)}
    >
      <span className={`flex items-center gap-1 ${justifyMap[align]}`}>
        {label}
        {active
          ? sort.dir === 'asc' ? <ChevronUp size={11} /> : <ChevronDown size={11} />
          : <ChevronsUpDown size={11} className="opacity-35" />}
      </span>
    </th>
  );
}

// ─── Modal de detalhe do SKU (mesmo do Inventory) ────────────────────────────

function SkuDetailModal({
  sellerId, sku, onClose,
}: {
  sellerId: number; sku: string; onClose: () => void;
}) {
  const isMobile = useIsMobile();
  const [days, setDays] = useState(90);
  const chartColors = useChartColors();
  const { data, isLoading } = useQuery(
    ['sku-history-portal', sellerId, sku, days],
    () => inventoryApi.skuHistory(sellerId, sku, days).then(r => r.data),
    { keepPreviousData: true },
  );

  const periodSelect = (
    <select
      value={days}
      onChange={e => setDays(Number(e.target.value))}
      className="border border-line rounded-lg px-2 py-1.5 text-xs bg-surface-2 text-t1 outline-none focus:ring-2 focus:ring-violet-500"
    >
      <option value={30}>30 dias</option>
      <option value={60}>60 dias</option>
      <option value={90}>90 dias</option>
      <option value={180}>180 dias</option>
    </select>
  );

  const body = isLoading ? (
    <div className="flex items-center justify-center h-48 text-t4 text-sm">Carregando...</div>
  ) : data ? (
          <div className={isMobile ? 'space-y-5' : 'p-5 space-y-5'}>
            {/* KPIs */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { label: 'Saldo Atual',         value: data.current_stock,       color: 'text-t1',      unit: '' },
                { label: 'Média Diária (60d)',   value: data.avg_daily_sales_60d, color: 'text-info',   unit: '/dia' },
                { label: 'Total Saídas Período', value: data.total_sales_period,  color: 'text-bad',    unit: '' },
                {
                  label: 'Projeção Duração',
                  value: data.days_remaining != null ? data.days_remaining : '∞',
                  color: data.days_remaining != null && data.days_remaining < 30
                    ? 'text-bad' : 'text-violet-400',
                  unit: data.days_remaining != null ? ' dias' : '',
                },
              ].map(k => (
                <div key={k.label} className="bg-surface-2 rounded-xl p-3 text-center">
                  <p className="text-[10px] text-t4 uppercase tracking-wide mb-1">{k.label}</p>
                  <p className={`text-xl font-bold ${k.color}`}>{k.value}{k.unit}</p>
                </div>
              ))}
            </div>

            {/* Gráfico barras */}
            {data.chart_data && data.chart_data.length > 0 ? (
              <div>
                <p className="text-xs text-t3 font-medium mb-3">Saídas e Entradas por Dia</p>
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart data={data.chart_data} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke={chartColors.grid} />
                    <XAxis dataKey="date" tick={{ fontSize: 10, fill: chartColors.axisText }} interval="preserveStartEnd" />
                    <YAxis tick={{ fontSize: 10, fill: chartColors.axisText }} />
                    <Tooltip cursor={{ fill: chartColors.grid, fillOpacity: 0.35 }} contentStyle={{ fontSize: 12, borderRadius: 8, background: chartColors.tooltipBg, border: `1px solid ${chartColors.tooltipBorder}`, color: chartColors.tooltipText }} />
                    <Legend iconSize={10} wrapperStyle={{ fontSize: 11, color: chartColors.legendText }} />
                    <Bar dataKey="saidas"   name="Saídas"   fill={chartColors.bad} radius={[3, 3, 0, 0]} />
                    <Bar dataKey="entradas" name="Entradas" fill={chartColors.brand} radius={[3, 3, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <p className="text-center text-sm text-t4 py-8">Sem movimentações no período</p>
            )}

            {/* Alerta ruptura */}
            {data.days_remaining != null && data.days_remaining < 15 && (
              <div className="bg-bad-soft border border-bad/20 rounded-xl p-3 text-sm text-bad">
                ⚠️ Atenção: com a média atual, o estoque se esgota em <strong>{data.days_remaining} dias</strong>. Considere reabastecer.
              </div>
            )}
          </div>
  ) : (
    <p className="text-center text-sm text-t4 py-10">Nenhum dado encontrado para este SKU.</p>
  );

  if (isMobile) {
    return (
      <BottomSheet open onClose={onClose} title={sku}>
        <div className="flex items-center justify-between -mt-1 mb-4">
          <p className="text-xs text-t4">{data?.product_name}</p>
          {periodSelect}
        </div>
        {body}
      </BottomSheet>
    );
  }

  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4">
      <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between p-5 border-b border-line-soft sticky top-0 bg-surface z-10">
          <div>
            <h2 className="text-base font-semibold text-t1 font-mono">{sku}</h2>
            <p className="text-xs text-t4 mt-0.5">{data?.product_name}</p>
          </div>
          <div className="flex items-center gap-3">
            {periodSelect}
            <button onClick={onClose} className="text-t4 hover:text-t3">
              <X size={18} />
            </button>
          </div>
        </div>
        {body}
      </div>
    </div>
  );
}

// ─── Página principal ─────────────────────────────────────────────────────────

export default function SellerPortalPage() {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const userStr = localStorage.getItem('wms_user');
  const user = userStr ? JSON.parse(userStr) : {};
  const sellerId = user.seller_id;

  const today = todayBrasiliaStr();

  const [tab, setTab] = useState<Tab>('dashboard');
  // 18/12/2026: Movimentações e Lotes e Validades viraram botões dentro de Meu Estoque.
  const [stockView, setStockView] = useState<StockView>('pos');
  const [search, setSearch] = useState('');
  const [exportingStock, setExportingStock] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  // Hora Bipagem (17/12/2026): filtro "bipados de/até" e ordem — sobre a lista já carregada.
  const [bipFrom, setBipFrom] = useState('');
  const [bipTo, setBipTo] = useState('');
  const [ordSort, setOrdSort] = useState<'' | 'bip_desc' | 'bip_asc'>('');
  const [dateFrom, setDateFrom] = useState(today);
  const [dateTo, setDateTo]     = useState(today);
  const [sort, setSort] = useState<SortState>({ col: '', dir: null });
  // Filtros do Estoque (client-side, sobre o payload que já vem completo)
  // Período é filtro de SERVIDOR: muda entradas, saídas, saldo e valor total.
  const [stkPeriod, setStkPeriod] = useState<StockPeriod>({ kind: 'all' });
  const [stkSituacao, setStkSituacao] = useState<'' | 'com' | 'ruptura'>('');
  const [stkPrevisao, setStkPrevisao] = useState<'' | '7' | '15' | '30' | 'sem'>('');
  const [stkForecast, setStkForecast] = useState<string[]>([]);
  const [stkSemValor, setStkSemValor] = useState(false);
  const [showValuesModal, setShowValuesModal] = useState(false);
  // Filtro de datas para movimentações — padrão 90 dias (os presets cobrem o resto)
  const defaultMovFrom = (() => { const d = new Date(); d.setDate(d.getDate() - 90); return d.toISOString().slice(0,10); })();
  const [movDateFrom, setMovDateFrom] = useState(defaultMovFrom);
  const [movDateTo,   setMovDateTo]   = useState(today);
  const [movTypeFilter, setMovTypeFilter] = useState<'' | 'Entrada' | 'Saída'>('');
  const [movNature,  setMovNature]  = useState('');
  const [movNfMode,  setMovNfMode]  = useState<'' | 'com' | 'sem'>('');
  const [movMinQty,  setMovMinQty]  = useState('');
  const [movNf,      setMovNf]      = useState('');
  const [movSort, setMovSort] = useState<{ col: string; dir: 'asc' | 'desc' }>({ col: 'movement_date', dir: 'desc' });
  const [movFiltersOpen, setMovFiltersOpen] = useState(false);

  const setMovPreset = (days: number | 'all') => {
    setMovDateTo(today);
    if (days === 'all') { setMovDateFrom('2015-01-01'); return; }
    const d = new Date(); d.setDate(d.getDate() - days);
    setMovDateFrom(d.toISOString().slice(0, 10));
  };
  const toggleIn = (arr: string[], v: string) =>
    arr.includes(v) ? arr.filter(x => x !== v) : [...arr, v];
  const [selectedSku, setSelectedSku] = useState<string | null>(null);
  // Movimentações: renderização capada — pinta só as primeiras N linhas e
  // revela mais 3k a cada vez que o rodapé entra em vista. Um seller com ~1 ano
  // de histórico pode ter dezenas de milhares de movimentos; montar todas as
  // <tr>/cards de uma vez travava a aba. Busca, filtro e ordenação continuam
  // operando sobre o conjunto completo (filteredMovements) — só a exibição é limitada.
  const MOV_PAGE = 3000;
  const [movVisible, setMovVisible] = useState(MOV_PAGE);
  const movSentinelRef = useRef<HTMLDivElement | null>(null);
  // Pedidos: mesmo mecanismo (ver comentário acima) — 17/09/2026, depois de
  // tirar o limit(500) do backend.
  const [ordersVisible, setOrdersVisible] = useState(500);
  const ordersSentinelRef = useRef<HTMLDivElement | null>(null);

  // ── Dados ──────────────────────────────────────────────────────────────────

  const { data: dashboard, isLoading: dashboardLoading } = useQuery(
    ['seller-dashboard', sellerId, dateFrom, dateTo],
    () => sellerId ? dashboardApi.seller({ seller_id: sellerId, date_from: dateFrom, date_to: dateTo }).then(r => r.data) : null,
    { enabled: !!sellerId, refetchInterval: 60000 },
  );

  const { data: stock = [], isFetching: stockFetching, refetch: refetchStock } = useQuery(
    ['seller-stock', sellerId, periodParam(stkPeriod) ?? 'all'],
    () => sellerId ? inventoryApi.stock(sellerId, periodParam(stkPeriod)).then(r => r.data) : [],
    { enabled: !!sellerId },
  );

  const { data: movements = [], isFetching: movementsFetching } = useQuery(
    ['seller-movements', sellerId, movDateFrom, movDateTo],
    () => sellerId ? inventoryApi.movements(sellerId, movDateFrom, movDateTo).then(r => r.data) : [],
    { enabled: !!sellerId && tab === 'stock' && stockView === 'mov' },
  );

  // Ponto vermelho em "Meu Estoque" / "Vencimentos" (18/12/2026): existe lote
  // VENCIDO sem pedido de descarte/retirada (pedido em aberto ou atendido conta
  // como destinado, mesmo parcial). Os lotes em aviso não contam mais.
  // Polling mais lento (120s) — é só o indicador do menu.
  const { data: expiryPendingCount = 0 } = useQuery(
    ['seller-expiry-pending', sellerId],
    async () => {
      if (!sellerId) return 0;
      const [lines, disposals] = await Promise.all([
        expiryApi.listLines({ seller_id: sellerId }).then(r => r.data),
        expiryApi.listDisposals({ seller_id: sellerId }).then(r => r.data),
      ]);
      const destined = new Set(disposals.filter(d => d.status !== 'cancelado').map(d => d.expiry_line_id));
      return lines.filter(l => l.state === 'ativo' && l.situation === 'vencido' && !destined.has(l.id)).length;
    },
    { enabled: !!sellerId, refetchInterval: 120_000, refetchOnWindowFocus: false },
  );
  const expiryHasPending = expiryPendingCount > 0;

  // Portal do seller: SEMPRE mostra o loader ao trocar de tela ou filtrar
  // (não só na 1ª carga) — decisão explícita, pra o cliente nunca achar que
  // travou. Só a query de "orders" usa isLoading puro (ela faz polling de
  // 60s em segundo plano; isFetching ali piscaria o loader a cada minuto).
  const activeTabLoading =
    (tab === 'orders' && dashboardLoading) ||
    (tab === 'stock' && stockView === 'pos' && stockFetching) ||
    (tab === 'stock' && stockView === 'mov' && movementsFetching);
  const showFulfillmentLoader = useDelayedLoading(activeTabLoading, 150);

  // Quadro com o motivo completo de uma NF interrompida (aba Pedidos).
  const [reasonOrder, setReasonOrder] = useState<any | null>(null);
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [pwdForm, setPwdForm] = useState({ current: '', next: '', confirm: '' });
  const [pwdSaving, setPwdSaving] = useState(false);

  const handleLogout = () => {
    localStorage.removeItem('wms_token');
    localStorage.removeItem('wms_user');
    navigate('/login');
  };

  const handlePwdSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwdForm.next.length < 6) { toast.error('A nova senha deve ter pelo menos 6 caracteres'); return; }
    if (pwdForm.next !== pwdForm.confirm) { toast.error('As senhas não coincidem'); return; }
    setPwdSaving(true);
    try {
      await authApi.changePassword(pwdForm.current, pwdForm.next);
      toast.success('Senha alterada com sucesso!');
      setPwdForm({ current: '', next: '', confirm: '' });
      setShowPwdModal(false);
    } catch (err: any) {
      toast.error(err.response?.data?.detail || 'Erro ao alterar senha');
    } finally {
      setPwdSaving(false);
    }
  };

  // ── Pedidos ────────────────────────────────────────────────────────────────

  const orders = dashboard?.recent_orders ?? [];
  const filteredOrders = orders.filter((o: any) =>
    (!search || o.nf_number?.includes(search) || o.customer_name?.toLowerCase().includes(search.toLowerCase())) &&
    (!statusFilter || (
      statusFilter === STATUS_FILTER_NOT_COMPLETED
        ? (o.status !== 'completed' && o.status !== 'interrupted')
        : (STATUS_CONFIG[o.status]?.label ?? o.status) === statusFilter
    )) &&
    // Bipados de/até: compara o dia cortado do texto (nunca passa por Date — fuso).
    (!(bipFrom || bipTo) || (!!o.completed_at
      && (!bipFrom || o.completed_at.slice(0, 10) >= bipFrom)
      && (!bipTo || o.completed_at.slice(0, 10) <= bipTo))),
  );
  if (ordSort) {
    // Sem hora vai sempre para o fim. Texto ISO ordena igual à data.
    filteredOrders.sort((a: any, b: any) => {
      if (!a.completed_at) return b.completed_at ? 1 : 0;
      if (!b.completed_at) return -1;
      const c = a.completed_at < b.completed_at ? -1 : a.completed_at > b.completed_at ? 1 : 0;
      return ordSort === 'bip_asc' ? c : -c;
    });
  }

  // Renderização incremental (mesmo mecanismo de Movimentações) — a lista de
  // pedidos não tem mais teto no backend (17/09/2026), então sellers grandes
  // podem ter milhares de linhas; só a exibição é paginada, filtro/busca
  // continuam operando sobre o conjunto completo.
  const ORD_PAGE = 500;
  const ordersShown = filteredOrders.slice(0, ordersVisible);
  const ordersHasMore = ordersVisible < filteredOrders.length;

  // ── Estoque com sort ───────────────────────────────────────────────────────

  const handleSort = (col: string) => {
    setSort(prev =>
      prev.col === col
        ? { col, dir: prev.dir === 'asc' ? 'desc' : prev.dir === 'desc' ? null : 'asc' }
        : { col, dir: 'asc' },
    );
  };

  const filteredStock: any[] = useMemo(() => {
    const q = search.toLowerCase();
    const f = (stock as any[]).filter(s => {
      if (q &&
        !s.sku.toLowerCase().includes(q) &&
        !(s.product_name ?? '').toLowerCase().includes(q)) return false;
      const saldo = s.current_stock ?? s.final_stock ?? 0;
      if (stkSituacao === 'com' && saldo <= 0) return false;
      if (stkSituacao === 'ruptura' && saldo > 0) return false;
      const dr = s.days_remaining;
      if (stkPrevisao === 'sem' && dr != null) return false;
      if (stkPrevisao === '7'  && !(dr != null && dr <= 7))  return false;
      if (stkPrevisao === '15' && !(dr != null && dr <= 15)) return false;
      if (stkPrevisao === '30' && !(dr != null && dr <= 30)) return false;
      if (stkForecast.length && !stkForecast.includes(s.forecast_status)) return false;
      if (stkSemValor && s.seller_unit_value != null) return false;
      return true;
    });
    if (!sort.col || !sort.dir) return f;
    return [...f].sort((a, b) => {
      const av = a[sort.col];
      const bv = b[sort.col];
      const an = av == null || av === '';
      const bn = bv == null || bv === '';
      if (an && bn) return 0;
      if (an) return 1;          // nulos/vazios sempre no fim, independe da direção
      if (bn) return -1;
      const cmp = typeof av === 'number' && typeof bv === 'number'
        ? av - bv
        : String(av).localeCompare(String(bv), 'pt-BR');
      return sort.dir === 'asc' ? cmp : -cmp;
    });
  }, [stock, search, sort, stkSituacao, stkPrevisao, stkForecast, stkSemValor]);

  const stockFiltersActive =
    !!stkSituacao || !!stkPrevisao || !!stkForecast.length || stkSemValor;

  // Totais do topo: R$, entradas e saídas — acompanha filtros e busca (mesmo filteredStock).
  // SKU sem valor ou com saldo negativo (total_value nulo) fica fora da soma.
  const stockValueSummary = useMemo(() => {
    let cents = 0;
    let semValor = 0;
    let entradas = 0;
    let saidas = 0;
    for (const s of filteredStock) {
      entradas += s.total_in ?? 0;
      saidas += s.total_out ?? 0;
      if (s.seller_unit_value == null) semValor += 1;
      if (s.total_value != null) cents += Math.round(s.total_value * 100);
    }
    return { total: cents / 100, semValor, entradas, saidas };
  }, [filteredStock]);
  const stockIsFiltered = stockFiltersActive || !!search.trim();
  const stockSortValue =
    STOCK_SORT_OPTIONS.find(o => o.col === sort.col && o.dir === sort.dir)?.value ?? 'custom';

  // ── Movimentações filtradas ────────────────────────────────────────────────

  const filteredMovements: any[] = useMemo(() => {
    let list = movements as any[];
    // filtro texto
    if (search) {
      const q = search.toLowerCase();
      list = list.filter(m =>
        m.sku?.toLowerCase().includes(q) ||
        (m.product_name ?? '').toLowerCase().includes(q) ||
        (m.nf_number ?? '').includes(q),
      );
    }
    // filtro tipo
    if (movTypeFilter) list = list.filter(m => m.movement_type === movTypeFilter);
    // natureza
    if (movNature) list = list.filter(m => m.nature === movNature);
    // com / sem NF
    if (movNfMode === 'com') list = list.filter(m => !!m.nf_number);
    if (movNfMode === 'sem') list = list.filter(m => !m.nf_number);
    // quantidade mínima
    if (movMinQty) {
      const min = Number(movMinQty);
      if (!Number.isNaN(min)) list = list.filter(m => Number(m.quantity) >= min);
    }
    // NF (casa o começo do número)
    if (movNf.trim()) {
      const nf = movNf.trim();
      list = list.filter(m => String(m.nf_number ?? '').startsWith(nf));
    }
    // sort
    list = [...list].sort((a, b) => {
      const dir = movSort.dir === 'asc' ? 1 : -1;
      const va = a[movSort.col] ?? '';
      const vb = b[movSort.col] ?? '';
      if (movSort.col === 'quantity') return (Number(va) - Number(vb)) * dir;
      return String(va).localeCompare(String(vb)) * dir;
    });
    return list;
  }, [movements, search, movTypeFilter, movNature, movNfMode, movMinQty, movNf, movSort]);

  const movNatures = useMemo(
    () => Array.from(new Set((movements as any[]).map(m => m.nature).filter(Boolean))).sort(),
    [movements],
  );
  const movFiltersActive =
    !!movTypeFilter || !!movNature || !!movNfMode || !!movMinQty || !!movNf.trim() ||
    movDateFrom !== defaultMovFrom || movDateTo !== today;
  const clearMovFilters = () => {
    setMovTypeFilter(''); setMovNature(''); setMovNfMode(''); setMovMinQty(''); setMovNf('');
    setMovDateFrom(defaultMovFrom); setMovDateTo(today);
  };

  const movShown = filteredMovements.slice(0, movVisible);
  const movHasMore = movVisible < filteredMovements.length;

  // Volta a janela ao início sempre que o recorte muda (senão o usuário
  // continuaria vendo a fatia antiga depois de filtrar/ordenar/trocar de aba).
  useEffect(() => {
    setMovVisible(MOV_PAGE);
  }, [search, movTypeFilter, movNature, movNfMode, movMinQty, movNf, movDateFrom, movDateTo, movSort, tab, stockView]);

  // Carrega mais 3k quando o rodapé da lista se aproxima da viewport.
  useEffect(() => {
    if (tab !== 'stock' || stockView !== 'mov' || !movHasMore) return;
    const el = movSentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setMovVisible(v => Math.min(v + MOV_PAGE, filteredMovements.length));
        }
      },
      { rootMargin: '600px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [tab, stockView, movHasMore, filteredMovements.length]);

  // Pedidos: mesmo mecanismo de carregar mais ao rolar (17/09/2026).
  useEffect(() => {
    setOrdersVisible(500);
  }, [search, statusFilter, dateFrom, dateTo, tab, bipFrom, bipTo, ordSort]);

  useEffect(() => {
    if (tab !== 'orders' || !ordersHasMore) return;
    const el = ordersSentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setOrdersVisible(v => Math.min(v + ORD_PAGE, filteredOrders.length));
        }
      },
      { rootMargin: '600px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [tab, ordersHasMore, filteredOrders.length]);

  const completionPct  = dashboard?.completion_rate ?? 0;
  const sellerName     = dashboard?.seller_name ?? user.seller_name ?? 'Seller';
  const lowStockCount  = (stock as any[]).filter((s: any) => s.forecast_status === 'Baixo').length;
  const ordersCompleted = dashboard?.orders_completed ?? 0;
  const ordersPending   = dashboard?.orders_pending ?? 0;
  const ordersInterrupted = orders.filter((o: any) => o.status === 'interrupted').length;
  const initials = user.name
    ? user.name.split(' ').map((n: string) => n[0]).slice(0, 2).join('').toUpperCase()
    : 'S';

  // ── Nav da sidebar ─────────────────────────────────────────────────────────

  const navItems: { id: Tab; label: string; icon: React.ElementType }[] = [
    { id: 'dashboard', label: 'Dashboard',      icon: LayoutDashboard },
    { id: 'orders',    label: 'Meus Pedidos',   icon: ClipboardList },
    { id: 'stock',     label: 'Meu Estoque',    icon: Warehouse },
    // 18/12/2026: aba "SKUs não bipados" escondida do portal (decisão do dono).
    // A funcionalidade segue ativa no servidor; para religar, volte este item,
    // a descrição e a renderização de <SellerUnscannedTab>.
    { id: 'finance',   label: 'Financeiro',     icon: Receipt },
    { id: 'supplies',  label: 'Insumos',        icon: PackagePlus },
    { id: 'inbound',   label: isMobile ? 'Inbound' : 'Agendamento de Inbound', icon: Truck },
  ];

  // ─── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="flex h-screen overflow-hidden bg-app">
      {user.role === 'client' && <ExpiryLoginModal onOpenTab={() => { setTab('stock'); setStockView('ven'); }} />}

      {/* ══ SIDEBAR (desktop) ════════════════════════════════════════════════ */}
      {!isMobile && (
      <aside
        className="w-56 flex flex-col flex-shrink-0 border-r bg-sidebar border-brand-line"
      >
        {/* Logo + seller */}
        <div className="p-4 border-b border-line-soft">
          <div className="flex items-center gap-2.5 mb-3">
            <Logo size={32} />
            <div className="flex-1 min-w-0">
              <div className="text-xs font-bold text-t1 leading-tight">Kiwkiw WMS</div>
              <div className="text-[9px] font-medium text-t4">
                Portal do Seller
              </div>
            </div>
            <ThemeToggle />
          </div>
          {/* Seller em destaque */}
          <div className="rounded-xl px-3 py-2.5" style={{
            background: 'linear-gradient(135deg, rgba(123,99,232,0.25) 0%, rgba(61,217,164,0.12) 100%)',
            border: '1px solid rgba(123,99,232,0.30)',
          }}>
            <p className="text-[9px] uppercase tracking-widest font-bold mb-0.5 text-t4">Seller</p>
            <p className="text-sm font-bold text-t1 leading-tight truncate">{sellerName}</p>
          </div>
        </div>

        {/* KPIs compactos */}
        <div className="px-3 py-3 border-b border-line-soft space-y-1.5">
          <p className="text-[9px] font-bold uppercase tracking-widest mb-2 text-t5">Período</p>
          {[
            { label: 'Pedidos',       value: dashboard?.total_orders ?? 0,  color: 'text-t2' },
            { label: 'Concluídos',    value: ordersCompleted,                color: 'text-ok' },
            { label: 'Em separação',  value: ordersPending,                  color: 'text-violet-400' },
            { label: 'Estoque Baixo', value: (stock as any[]).filter((s: any) => s.forecast_status === 'Baixo').length, color: 'text-bad' },
            // Só informativo: já está dentro de "Concluídos".
            { label: 'Interrompidos', value: ordersInterrupted,              color: 'text-warn' },
          ].map(k => (
            <div key={k.label} className="flex items-center justify-between">
              <span className="text-[11px] text-t4">{k.label}</span>
              <span className={`text-sm font-bold ${k.color}`}>{k.value}</span>
            </div>
          ))}
          <div className="mt-2">
            <div className="flex justify-between text-[10px] text-t4 mb-1">
              <span>Progresso</span>
              <span>{completionPct.toFixed(0)}%</span>
            </div>
            <div className="w-full bg-surface-2 rounded-full h-1.5">
              <div className="bg-violet-500 h-1.5 rounded-full transition-all"
                style={{ width: `${completionPct}%` }} />
            </div>
          </div>
        </div>

        {/* Nav */}
        <nav className="flex-1 overflow-y-auto py-3 px-2.5">
          <p className="px-2 mb-1.5 text-[9px] font-bold uppercase tracking-[0.12em] text-t5">Consultas</p>
          {navItems.map(({ id, label, icon: Icon }) => {
            const isActive = tab === id;
            const showDot = id === 'stock' && expiryHasPending;
            return (
              <button
                key={id}
                onClick={() => { setTab(id); setSearch(''); }}
                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] transition-all mb-0.5 text-left
                  ${isActive ? 'text-t1 font-medium' : 'text-t3 hover:text-t2 hover:bg-surface-2'}`}
                style={isActive ? {
                  background: 'rgb(var(--brand-soft))',
                  border: '1px solid rgb(var(--brand-line))',
                  color: 'rgb(var(--t1))',
                } : {}}
              >
                <Icon size={14} style={isActive ? { color: 'rgb(var(--brand))' } : {}} />
                <span className="flex-1">{label}</span>
                {showDot && (
                  <span className="w-2 h-2 rounded-full" style={{ background: 'rgb(var(--bad))' }}
                    title="Lote vencido aguardando descarte ou retirada" />
                )}
              </button>
            );
          })}

        </nav>

        {/* User / Logout */}
        <div className="p-3 border-t border-line-soft">
          <div className="flex items-center gap-2.5 mb-2.5">
            <div className="w-8 h-8 rounded-lg bg-violet-900/50 flex items-center justify-center flex-shrink-0">
              <span className="text-xs font-bold text-violet-300">{initials}</span>
            </div>
            <div className="min-w-0">
              <p className="text-[12px] font-semibold text-t2 truncate">{user.name}</p>
              <p className="text-[10px] text-t4 truncate">
                {format(new Date(), 'dd/MM/yyyy', { locale: ptBR })}
              </p>
            </div>
          </div>
          <button
            onClick={() => setShowPwdModal(true)}
            className="w-full flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs text-t4
              hover:text-violet-400 hover:bg-violet-900/15 transition mb-1"
          >
            <KeyRound size={12} /> Alterar senha
          </button>
          <button
            onClick={handleLogout}
            className="w-full flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs text-t4
              hover:text-bad hover:bg-bad-soft transition"
          >
            <LogOut size={12} /> Sair
          </button>
        </div>
      </aside>
      )}

      {/* Modal alterar senha */}
      {reasonOrder && (
        <div
          className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4"
          onClick={() => setReasonOrder(null)}
        >
          <div
            className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-md p-6"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-semibold text-t1 text-sm">Motivo da interrupção</h3>
              <button onClick={() => setReasonOrder(null)} className="text-t4 hover:text-t3"><X size={16} /></button>
            </div>
            <p className="text-xs text-t4 mb-3">
              NF <span className="font-mono text-t3">{reasonOrder.nf_number}</span>
              {reasonOrder.customer_name ? ` · ${reasonOrder.customer_name}` : ''}
            </p>
            {/* Vários motivos vêm separados por " | " — um por linha. */}
            <div className="text-sm text-t1 break-words max-h-72 overflow-y-auto bg-surface-2 border border-line-soft rounded-xl px-3 py-2.5 space-y-1.5">
              {String(reasonOrder.interrupt_reason).split(' | ').map((linha: string, i: number) => (
                <p key={i} className="whitespace-pre-wrap">{linha}</p>
              ))}
            </div>
            <div className="flex justify-end mt-4">
              <button
                onClick={() => setReasonOrder(null)}
                className="px-4 py-2 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {showPwdModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-surface border border-line rounded-2xl shadow-2xl w-full max-w-xs p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-semibold text-t1 text-sm flex items-center gap-2"><KeyRound size={15} className="text-violet-400" /> Alterar Senha</h3>
              <button onClick={() => setShowPwdModal(false)} className="text-t4 hover:text-t3"><X size={16} /></button>
            </div>
            <form onSubmit={handlePwdSave} className="space-y-3">
              <div>
                <label className="block text-xs text-t3 mb-1">Senha atual *</label>
                <input type="password" value={pwdForm.current} onChange={e => setPwdForm(p => ({ ...p, current: e.target.value }))}
                  name="current-password"
                  autoComplete="current-password"
                  data-lpignore="true"
                  data-1p-ignore
                  className="w-full bg-surface-2 border border-line rounded-lg px-3 py-2 text-sm text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
              </div>
              <div>
                <label className="block text-xs text-t3 mb-1">Nova senha *</label>
                <input type="password" value={pwdForm.next} onChange={e => setPwdForm(p => ({ ...p, next: e.target.value }))}
                  name="new-password"
                  autoComplete="new-password"
                  data-lpignore="true"
                  data-1p-ignore
                  placeholder="Mínimo 6 caracteres"
                  className="w-full bg-surface-2 border border-line rounded-lg px-3 py-2 text-sm text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
              </div>
              <div>
                <label className="block text-xs text-t3 mb-1">Confirmar *</label>
                <input type="password" value={pwdForm.confirm} onChange={e => setPwdForm(p => ({ ...p, confirm: e.target.value }))}
                  name="confirm-new-password"
                  autoComplete="new-password"
                  data-lpignore="true"
                  data-1p-ignore
                  className="w-full bg-surface-2 border border-line rounded-lg px-3 py-2 text-sm text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
              </div>
              <div className="flex gap-2 pt-1">
                <button type="button" onClick={() => setShowPwdModal(false)}
                  className="flex-1 py-2 text-xs text-t3 border border-line rounded-lg hover:bg-surface-2">Cancelar</button>
                <button type="submit" disabled={pwdSaving}
                  className="flex-1 py-2 text-xs text-t1 bg-violet-600 rounded-lg hover:bg-violet-500 disabled:opacity-50">
                  {pwdSaving ? 'Salvando...' : 'Salvar'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ══ CONTEÚDO PRINCIPAL ════════════════════════════════════════════════ */}
      <div className="flex flex-col flex-1 min-w-0 overflow-hidden">

        {/* Topo (mobile) — nome do seller + acesso rápido a senha/logout */}
        {isMobile && (
          <div className="flex items-center gap-1.5 px-4 py-3 border-b border-line-soft flex-shrink-0">
            <div className="flex-1 min-w-0">
              <p className="text-[9px] uppercase tracking-widest font-bold text-t4">Seller</p>
              <p className="text-sm font-bold text-t1 truncate">{sellerName}</p>
            </div>
            <ThemeToggle />
            <button
              onClick={() => setShowPwdModal(true)}
              aria-label="Alterar senha"
              className="w-9 h-9 flex items-center justify-center rounded-lg text-t4 hover:text-violet-400 hover:bg-violet-900/15 transition"
            >
              <KeyRound size={16} />
            </button>
            <button
              onClick={handleLogout}
              aria-label="Sair"
              className="w-9 h-9 flex items-center justify-center rounded-lg text-t4 hover:text-bad hover:bg-bad-soft transition"
            >
              <LogOut size={16} />
            </button>
          </div>
        )}

      <main className="flex-1 overflow-y-auto">
        <div className={`relative ${isMobile ? 'p-4 space-y-4' : 'p-6 space-y-5'}`}>
          <FulfillmentLoader show={showFulfillmentLoader} title="Preparando seus dados" />

          {/* Aviso de estoque baixo (mobile) — substitui os KPIs fixos da sidebar */}
          {isMobile && lowStockCount > 0 && (
            <div className="flex items-center gap-2.5 rounded-xl border border-bad/25 px-3.5 py-2.5" style={{ background: 'rgba(226,75,74,0.08)' }}>
              <span className="text-base font-bold text-bad">{lowStockCount}</span>
              <span className="text-xs text-bad/85 flex-1">SKU{lowStockCount > 1 ? 's' : ''} com estoque baixo</span>
            </div>
          )}

          {/* Header */}
          <div>
            <h1 className="text-xl font-bold text-t1">
              {navItems.find(n => n.id === tab)?.label}
            </h1>
            <p className="text-sm text-t4 mt-0.5">
              {tab === 'dashboard' ? 'Visão geral da sua operação e do seu estoque' : ''}
              {tab === 'orders'    ? 'Acompanhe o status dos seus pedidos do dia' : ''}
              {tab === 'stock' && stockView === 'pos' ? 'Saldo, entradas e saídas por SKU — clique em uma linha para ver o gráfico do SKU' : ''}
              {tab === 'stock' && stockView === 'mov' ? 'Histórico de entradas e saídas de estoque' : ''}
              {tab === 'stock' && stockView === 'ven' ? 'Lotes e validades por SKU — informativo (não altera o estoque)' : ''}
              {tab === 'finance'   ? 'Suas faturas mensais na Kiwkiw' : ''}
              {tab === 'supplies'  ? 'Materiais sem código de barras — saldo estimado por regras que você define' : ''}
              {tab === 'inbound'   ? 'Agende a chegada das suas cargas no armazém' : ''}
            </p>
          </div>

          {/* ── DASHBOARD ────────────────────────────────────────────────── */}
          {tab === 'dashboard' && sellerId && (
            <SellerDashboardTab
              sellerId={sellerId}
              onSelectSku={setSelectedSku}
              dateFrom={dateFrom}
              dateTo={dateTo}
              onPeriodChange={(from, to) => { setDateFrom(from); setDateTo(to); }}
            />
          )}

          {/* ── FINANCEIRO ───────────────────────────────────────────────── */}
          {tab === 'finance' && sellerId && <SellerFinanceTab sellerId={sellerId} />}

          {/* ── INSUMOS ──────────────────────────────────────────────────── */}
          {tab === 'supplies' && sellerId && <SellerSuppliesTab sellerId={sellerId} />}
          {tab === 'inbound' && sellerId && <SellerInboundTab sellerId={sellerId} />}

          {/* ── PEDIDOS ──────────────────────────────────────────────────── */}
          {tab === 'orders' && (
            <>
              {/* Filtros: mesma barra de período do Dashboard + busca + status */}
              <PeriodFilter
                dateFrom={dateFrom}
                dateTo={dateTo}
                onChange={(from, to) => { setDateFrom(from); setDateTo(to); }}
              >
                <div className="relative flex-1 min-w-[160px]">
                  <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
                  <input value={search} onChange={e => setSearch(e.target.value)}
                    placeholder="Buscar NF ou cliente..."
                    type="search"
                    name="portal-order-search"
                    autoComplete="off"
                    data-lpignore="true"
                    data-1p-ignore
                    className="w-full pl-7 pr-3 py-1.5 border border-line rounded-lg text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
                </div>

                <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
                  className="border border-line rounded-lg px-3 py-1.5 text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500">
                  <option value="">Todos os status</option>
                  <option value={STATUS_FILTER_NOT_COMPLETED}>Não Concluídos</option>
                  {Array.from(new Set(Object.entries(STATUS_CONFIG).filter(([k]) => k !== 'cancelled').map(([, v]) => v.label)))
                    .map(label => <option key={label} value={label}>{label}</option>)}
                </select>

                <div className="flex flex-wrap items-center gap-1.5 text-xs text-t3">
                  <span className="whitespace-nowrap">Bipados de</span>
                  <input type="date" value={bipFrom} onChange={e => setBipFrom(e.target.value)}
                    className="w-[140px] min-w-0 border border-line rounded-lg px-2 py-1 text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
                  <span>até</span>
                  <input type="date" value={bipTo} onChange={e => setBipTo(e.target.value)}
                    className="w-[140px] min-w-0 border border-line rounded-lg px-2 py-1 text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
                  {(bipFrom || bipTo) && (
                    <button type="button" onClick={() => { setBipFrom(''); setBipTo(''); }}
                      className="text-t4 hover:text-t2 underline">limpar</button>
                  )}
                </div>

                <select value={ordSort} onChange={e => setOrdSort(e.target.value as any)}
                  className="border border-line rounded-lg px-3 py-1.5 text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500">
                  <option value="">Ordem: integração (padrão)</option>
                  <option value="bip_desc">Hora Bipagem: mais recente</option>
                  <option value="bip_asc">Hora Bipagem: mais antiga</option>
                </select>
              </PeriodFilter>

              {/* Total no topo — antes só aparecia no rodapé, obrigando rolar a lista
                  inteira pra saber quantos pedidos existem no período. */}
              <div className="text-xs text-t4 px-1">
                {filteredOrders.length} pedido(s)
                {dateFrom === dateTo
                  ? ` · ${format(new Date(dateFrom + 'T00:00:00'), "dd/MM/yyyy")}`
                  : ` · ${format(new Date(dateFrom + 'T00:00:00'), 'dd/MM')} → ${format(new Date(dateTo + 'T00:00:00'), 'dd/MM/yyyy')}`
                }
              </div>
              {filteredOrders.some((o: any) => o.unscanned_asterisk) && (
                <div className="text-xs text-t4 px-1">* concluída com SKU(s) sem leitura de código de barras</div>
              )}

              {/* Celular: cartões. A tabela de 6 colunas não cabe (e o overflow-hidden
                  cortava Status e Motivo sem rolagem). */}
              {isMobile ? (
                <div className="space-y-2">
                  {filteredOrders.length > 0 ? ordersShown.map((o: any) => {
                    const st = STATUS_CONFIG[o.status] ?? { label: o.status, cls: 'bg-line-strong text-t3' };
                    return (
                      <div key={o.id} className="p-3 rounded-xl border border-line-soft bg-surface">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-mono font-medium text-t1">NF {o.nf_number}</span>
                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            {o.completed_at && (
                              <span className="text-[11px] text-t4 whitespace-nowrap">Bipado {fmtBip(o.completed_at)}</span>
                            )}
                            <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${st.cls}`}>{st.label}{o.unscanned_asterisk ? '*' : ''}</span>
                          </div>
                        </div>
                        <p className="text-sm text-t2 mt-1 break-words">{o.customer_name}</p>
                        <p className="text-[11px] text-t4 mt-0.5">
                          {o.carrier || '—'} · {o.imported_at ? format(new Date(o.imported_at), 'dd/MM/yy') : o.order_date ? format(new Date(o.order_date + 'T00:00:00'), 'dd/MM/yy') : '—'}
                        </p>
                        {o.interrupt_reason && (
                          <button
                            type="button"
                            onClick={() => setReasonOrder(o)}
                            className="mt-2 w-full text-left rounded-lg bg-warn-soft px-2.5 py-1.5"
                          >
                            <span className="block text-[10px] uppercase tracking-wide text-warn font-semibold">Motivo</span>
                            <span className="block text-xs text-t2 line-clamp-2 break-words">{o.interrupt_reason}</span>
                          </button>
                        )}
                      </div>
                    );
                  }) : (
                    <p className="text-center text-sm text-t4 py-10">Nenhum pedido encontrado</p>
                  )}
                  {ordersHasMore && (
                    <div ref={ordersSentinelRef} className="py-4 text-center text-xs text-t4">
                      exibindo {ordersShown.length.toLocaleString('pt-BR')} de {filteredOrders.length.toLocaleString('pt-BR')} — role para carregar mais
                    </div>
                  )}
                </div>
              ) : (
              <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
                <table className="w-full">
                  <thead>
                    <tr className="bg-surface-2 border-b border-line-soft">
                      {['NF', 'Cliente Final', 'Hora Bipagem', 'Transportadora', 'Data da Integração', 'Status', 'Motivo'].map(h => (
                        <th key={h} className="text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredOrders.length > 0 ? ordersShown.map((o: any) => {
                      const st = STATUS_CONFIG[o.status] ?? { label: o.status, cls: 'bg-line-strong text-t3' };
                      return (
                        <tr key={o.id} className="border-b border-line-soft hover:bg-surface-2">
                          <td className="py-2.5 px-3 text-sm font-mono text-t2">{o.nf_number}</td>
                          <td className="py-2.5 px-3 text-sm text-t1">{o.customer_name}</td>
                          <td className="py-2.5 px-3 text-sm text-t3 whitespace-nowrap font-mono">{fmtBip(o.completed_at)}</td>
                          <td className="py-2.5 px-3 text-sm text-t3">{o.carrier || '—'}</td>
                          <td className="py-2.5 px-3 text-sm text-t3">
                            {o.imported_at ? format(new Date(o.imported_at), 'dd/MM/yy') : o.order_date ? format(new Date(o.order_date + 'T00:00:00'), 'dd/MM/yy') : '—'}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${st.cls}`}>{st.label}{o.unscanned_asterisk ? '*' : ''}</span>
                          </td>
                          <td className="py-2.5 px-3 text-sm max-w-[16rem]">
                            {o.interrupt_reason ? (
                              <button
                                type="button"
                                onClick={() => setReasonOrder(o)}
                                title="Ver motivo completo"
                                className="block w-full text-left truncate text-t2 hover:text-violet-400 hover:underline"
                              >
                                {o.interrupt_reason}
                              </button>
                            ) : (
                              <span className="text-t5">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    }) : (
                      <tr><td colSpan={7} className="text-center text-sm text-t4 py-10">Nenhum pedido encontrado</td></tr>
                    )}
                  </tbody>
                </table>
                {ordersHasMore && (
                  <div ref={ordersSentinelRef} className="px-4 py-2.5 border-t border-line-soft text-xs text-t4 text-center">
                    exibindo {ordersShown.length.toLocaleString('pt-BR')} de {filteredOrders.length.toLocaleString('pt-BR')} — role para carregar mais
                  </div>
                )}
              </div>
              )}
            </>
          )}

          {/* ── ESTOQUE (tabela com sort + click p/ gráfico) ──────────────── */}
          {/* ── MEU ESTOQUE: 3 visões (18/12/2026), mesmo visual da tela interna ── */}
          {tab === 'stock' && (
            <div className="flex gap-1 flex-wrap">
              {(['pos', 'mov', 'ven'] as const).map(key => (
                <button
                  key={key}
                  onClick={() => setStockView(key)}
                  className={`relative px-4 py-2 rounded-lg text-sm font-medium transition ${
                    stockView === key ? 'text-t1' : 'text-t4 hover:text-t2'
                  }`}
                  style={stockView === key ? { background: 'rgba(123,99,232,0.20)', border: '1px solid rgba(123,99,232,0.30)' } : { border: '1px solid transparent' }}
                >
                  {key === 'pos' ? 'Posição de Estoque' : key === 'mov' ? 'Movimentações' : 'Vencimentos'}
                  {key === 'ven' && expiryHasPending && (
                    <span className="absolute top-1 right-1 w-2 h-2 rounded-full" style={{ background: 'rgb(var(--bad))' }} />
                  )}
                </button>
              ))}
            </div>
          )}

          {tab === 'stock' && stockView === 'ven' && sellerId && (
            <SellerExpiryTab
              sellerId={sellerId}
              portal
              portalSearch={search}
              onPortalSearch={setSearch}
              stockRows={stock as any[]}
            />
          )}

          {tab === 'stock' && stockView === 'pos' && (
            <>
              <div className="flex gap-3 items-center flex-wrap">
                <div className="relative max-w-sm flex-1 min-w-[160px]">
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
                  <input value={search} onChange={e => setSearch(e.target.value)}
                    placeholder="Buscar SKU ou produto..."
                    type="search"
                    name="portal-stock-search"
                    autoComplete="off"
                    data-lpignore="true"
                    data-1p-ignore
                    className="w-full pl-7 pr-3 py-2 border border-line rounded-lg text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
                </div>
                {sellerId && (
                  <button
                    disabled={exportingStock}
                    onClick={async () => {
                      setExportingStock(true);
                      try {
                        await inventoryApi.exportStockXlsx(sellerId, {
                          periods: periodParam(stkPeriod),
                          skus: filteredStock.map((s: any) => s.sku),
                        });
                        toast.success('Download concluído');
                      } catch {
                        toast.error('Falha ao gerar o Excel. Tente novamente.');
                      } finally {
                        setExportingStock(false);
                      }
                    }}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all border border-line text-t3 hover:text-t1 hover:bg-surface-2 hover:border-line-strong disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {exportingStock
                      ? <><span className="w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin" /> Baixando...</>
                      : <><Download size={14} /> Exportar Excel</>}
                  </button>
                )}
                {sellerId && (
                  <button
                    onClick={() => setShowValuesModal(true)}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all border border-line text-t3 hover:text-t1 hover:bg-surface-2 hover:border-line-strong"
                  >
                    <FileSpreadsheet size={14} /> Valores por Excel
                  </button>
                )}
              </div>

              <StockPeriodFilter value={stkPeriod} onChange={setStkPeriod} />
              {stkPeriod.kind !== 'all' && (
                <p className="text-xs text-t3 px-1">
                  Entradas e Saídas de <b className="text-t1">{periodLabel(stkPeriod)}</b>.
                  {' '}Saldo e Valor Total de {periodBalanceDate(stkPeriod) === 'hoje' ? 'hoje' : `${periodBalanceDate(stkPeriod)}, com o Valor Un atual`}.
                  {' '}Previsão e Status são sempre de hoje.
                </p>
              )}

              {/* Totais do topo (acompanham período, filtros e busca) */}
              <div className="flex items-baseline gap-x-3 gap-y-1 flex-wrap bg-surface/60 border border-line-soft rounded-xl px-3.5 py-2.5">
                <span className="text-[11px] font-semibold text-t4 uppercase tracking-wide">
                  Valor total do estoque{stockIsFiltered ? ' (filtrado)' : ''}
                </span>
                <span className="text-lg font-bold text-t1 tabular-nums">{fmtBRL(stockValueSummary.total)}</span>
                <span className="text-xs text-t4">
                  · {stockValueSummary.semValor} SKU{stockValueSummary.semValor === 1 ? '' : 's'} sem valor
                </span>
                <span className="flex items-baseline gap-3 sm:ml-auto text-xs text-t4">
                  <span>Entradas <b className="text-base font-bold text-ok tabular-nums">+{stockValueSummary.entradas.toLocaleString('pt-BR')}</b></span>
                  <span>Saídas <b className="text-base font-bold text-bad tabular-nums">-{stockValueSummary.saidas.toLocaleString('pt-BR')}</b></span>
                </span>
              </div>

              {/* Ordenação + filtros (desktop e mobile) */}
              <div className="flex flex-col gap-2.5 bg-surface/60 border border-line-soft rounded-xl px-3.5 py-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] font-semibold text-t4 uppercase tracking-wide">Ordenar</span>
                  <select
                    value={stockSortValue}
                    onChange={e => {
                      const o = STOCK_SORT_OPTIONS.find(x => x.value === e.target.value);
                      if (o) setSort({ col: o.col, dir: o.dir });
                    }}
                    className="border border-line rounded-lg px-2.5 py-1.5 text-xs bg-surface-2 text-t1 outline-none focus:ring-2 focus:ring-violet-500"
                  >
                    {stockSortValue === 'custom' && <option value="custom">Personalizado (cabeçalho)</option>}
                    {STOCK_SORT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] font-semibold text-t4 uppercase tracking-wide mr-0.5">Saldo</span>
                  <Chip active={stkSituacao === 'com'}     onClick={() => setStkSituacao(v => v === 'com' ? '' : 'com')}>Com saldo</Chip>
                  <Chip active={stkSituacao === 'ruptura'} onClick={() => setStkSituacao(v => v === 'ruptura' ? '' : 'ruptura')}>Em ruptura</Chip>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] font-semibold text-t4 uppercase tracking-wide mr-0.5">Previsão</span>
                  {([['7', '≤ 7 dias'], ['15', '≤ 15 dias'], ['30', '≤ 30 dias'], ['sem', 'Sem previsão']] as const).map(([v, l]) => (
                    <Chip key={v} active={stkPrevisao === v} onClick={() => setStkPrevisao(x => x === v ? '' : v)}>{l}</Chip>
                  ))}
                  <span className="w-px h-4 bg-line mx-1" />
                  <span className="text-[11px] font-semibold text-t4 uppercase tracking-wide mr-0.5">Status</span>
                  {STOCK_FORECASTS.map(fc => (
                    <Chip key={fc} active={stkForecast.includes(fc)} onClick={() => setStkForecast(a => toggleIn(a, fc))}>{fc}</Chip>
                  ))}
                  <span className="w-px h-4 bg-line mx-1" />
                  <Chip active={stkSemValor} onClick={() => setStkSemValor(v => !v)}>Sem valor cadastrado</Chip>
                  {stockFiltersActive && (
                    <button
                      onClick={() => { setStkSituacao(''); setStkPrevisao(''); setStkForecast([]); setStkSemValor(false); }}
                      className="text-[11px] text-t4 hover:text-bad underline ml-1"
                    >
                      Limpar filtros
                    </button>
                  )}
                </div>
              </div>

              {isMobile ? (
                <div className="space-y-2">
                  {filteredStock.length > 0 ? filteredStock.map((s: any) => {
                    const stockVal = s.current_stock ?? s.final_stock ?? 0;
                    const fs       = s.forecast_status ?? '';
                    const noStock  = stockVal <= 0;
                    const stripe =
                      fs === 'Alto'  ? 'rgb(var(--ok))' :
                      fs === 'Médio' ? 'rgb(var(--warn))' :
                      fs === 'Baixo' || fs === 'Sem Produto' ? 'rgb(var(--bad))' : 'rgb(var(--t5))';
                    const forecastCls =
                      fs === 'Sem Produto'            ? 'bg-bad-soft text-bad font-bold' :
                      fs === 'Sem Dados Suficientes'  ? 'bg-line-strong/50 text-t4' :
                      fs === 'Baixo'                  ? 'bg-bad-soft text-bad font-semibold' :
                      fs === 'Médio'                  ? 'bg-warn-soft text-warn' :
                      fs === 'Alto'                   ? 'bg-ok-soft text-ok' : 'bg-line-strong/40 text-t4';
                    return (
                      <div
                        key={s.sku}
                        onClick={() => setSelectedSku(s.sku)}
                        className="flex gap-2.5 p-3 rounded-xl border border-line-soft bg-surface active:bg-surface-2 cursor-pointer"
                      >
                        <div className="w-[3px] rounded-full flex-shrink-0" style={{ background: stripe }} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="text-sm font-semibold text-t1 truncate">{s.product_name}</span>
                            <span className={`text-base font-bold tabular-nums flex-shrink-0 ${noStock ? 'text-bad' : 'text-t1'}`}>{stockVal}</span>
                          </div>
                          <p className="text-[11px] font-mono text-t4 mt-0.5">{s.sku}</p>
                          <div className="flex items-center gap-3 mt-1.5 flex-wrap">
                            <span className="text-[11px] text-t4">entradas <b className="text-ok font-medium">+{s.total_in ?? s.entries ?? 0}</b></span>
                            <span className="text-[11px] text-t4">saídas <b className="text-bad font-medium">-{s.total_out ?? s.exits ?? 0}</b></span>
                            <span className={`text-[10px] px-2 py-0.5 rounded-full ${forecastCls}`}>{fs || '—'}</span>
                          </div>
                          {s.days_remaining != null && (
                            <p className="text-[11px] text-t3 mt-1">previsão: {s.days_remaining} dia{s.days_remaining === 1 ? '' : 's'}</p>
                          )}
                          <div className="flex items-center justify-between gap-2 mt-2 pt-2 border-t border-line-soft">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[11px] text-t4">Valor Un</span>
                              <UnitValueCell sku={s.sku} value={s.seller_unit_value ?? null} onSaved={() => refetchStock()} compact />
                            </div>
                            <span className="text-[11px] text-t4">
                              Total <b className="text-t1 font-semibold tabular-nums">{s.total_value != null ? fmtBRL(s.total_value) : '—'}</b>
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  }) : (
                    <p className="text-center text-sm text-t4 py-10">Nenhum produto no estoque</p>
                  )}
                  {filteredStock.length > 0 && (
                    <p className="text-xs text-t4 text-center pt-1">{filteredStock.length} de {(stock as any[]).length} SKU(s) — toque para ver o gráfico</p>
                  )}
                </div>
              ) : (
              <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
                <table className="w-full table-fixed">
                  <thead>
                    <tr className="bg-surface-2 border-b border-line-soft">
                      <SortTh label="SKU"       col="sku"              sort={sort} onSort={handleSort} align="left"   width="120px" />
                      <SortTh label="Produto"   col="product_name"    sort={sort} onSort={handleSort} align="left"   width="auto" />
                      <SortTh label="Entradas"  col="total_in"        sort={sort} onSort={handleSort} align="right"  width="90px" />
                      <SortTh label="Saídas"    col="total_out"       sort={sort} onSort={handleSort} align="right"  width="90px" />
                      <SortTh label="Saldo"     col="current_stock"   sort={sort} onSort={handleSort} align="right"  width="80px" />
                      <SortTh label="Previsão"  col="days_remaining"  sort={sort} onSort={handleSort} align="right"  width="90px" />
                      <SortTh label="Status"    col="forecast_status" sort={sort} onSort={handleSort} align="center" width="140px" />
                      <SortTh label="Valor Un"  col="seller_unit_value" sort={sort} onSort={handleSort} align="right" width="130px" />
                      <SortTh label="Valor Total" col="total_value"   sort={sort} onSort={handleSort} align="right"  width="120px" />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredStock.length > 0 ? filteredStock.map((s: any) => {
                      const stockVal = s.current_stock ?? s.final_stock ?? 0;
                      const fs       = s.forecast_status ?? '';
                      const noStock  = stockVal <= 0;
                      const isLow    = fs === 'Baixo';
                      const rowBg    = noStock ? 'bg-bad-soft' : isLow ? 'bg-warn-soft' : '';
                      const forecastCls =
                        fs === 'Sem Produto'            ? 'bg-bad-soft text-bad font-bold' :
                        fs === 'Sem Dados Suficientes'  ? 'bg-line-strong/50 text-t4' :
                        fs === 'Baixo'                  ? 'bg-bad-soft text-bad font-semibold' :
                        fs === 'Médio'                  ? 'bg-warn-soft text-warn' :
                        fs === 'Alto'                   ? 'bg-ok-soft text-ok' : 'bg-line-strong/40 text-t4';
                      return (
                        <tr
                          key={s.sku}
                          onClick={() => setSelectedSku(s.sku)}
                          className={`border-b border-line-soft cursor-pointer transition hover:bg-violet-900/15 ${rowBg}`}
                          title="Clique para ver gráfico deste SKU"
                        >
                          <td className="py-2.5 px-3 text-xs font-mono text-violet-300/80 align-middle">{s.sku}</td>
                          <td className="py-2.5 px-3 text-sm text-t1 truncate align-middle" style={{maxWidth:'220px'}}>{s.product_name}</td>
                          <td className="py-2.5 px-3 text-sm text-ok font-medium text-right tabular-nums align-middle">
                            +{s.total_in ?? s.entries ?? 0}
                          </td>
                          <td className="py-2.5 px-3 text-sm text-bad font-medium text-right tabular-nums align-middle">
                            -{s.total_out ?? s.exits ?? 0}
                          </td>
                          <td className={`py-2.5 px-3 text-sm font-bold text-right tabular-nums align-middle ${noStock ? 'text-bad' : 'text-t1'}`}>
                            {stockVal}
                          </td>
                          <td className="py-2.5 px-3 text-right tabular-nums align-middle">
                            {s.days_remaining != null
                              ? <span className="text-sm text-t2">{s.days_remaining}d</span>
                              : <span className="text-xs text-t5">—</span>}
                          </td>
                          <td className="py-2.5 px-3 text-center align-middle">
                            <span className={`inline-flex px-2 py-0.5 rounded-full text-xs ${forecastCls}`}>
                              {fs || '—'}
                            </span>
                          </td>
                          <td className="py-2 px-3 align-middle">
                            <UnitValueCell sku={s.sku} value={s.seller_unit_value ?? null} onSaved={() => refetchStock()} />
                          </td>
                          <td className="py-2.5 px-3 text-sm text-right tabular-nums align-middle text-t1">
                            {s.total_value != null ? fmtBRL(s.total_value) : <span className="text-xs text-t5">—</span>}
                          </td>
                        </tr>
                      );
                    }) : (
                      <tr><td colSpan={9}className="text-center text-sm text-t4 py-10">Nenhum produto no estoque</td></tr>
                    )}
                  </tbody>
                </table>
                <div className="px-4 py-2.5 border-t border-line-soft text-xs text-t4 flex items-center gap-2">
                  <BarChart2 size={11} className="text-violet-400" />
                  {filteredStock.length} de {(stock as any[]).length} SKU(s) — clique numa linha para ver o gráfico · Cabeçalhos para ordenar · Previsão baseada na média dos últimos 60 dias
                </div>
              </div>
              )}
            </>
          )}

          {/* ── MOVIMENTAÇÕES ─────────────────────────────────────────────── */}
          {tab === 'stock' && stockView === 'mov' && (
            <>
              {/* Barra de busca + tipo + exportar */}
              <div className="flex gap-3 items-center flex-wrap">
                <div className="relative flex-1 min-w-[160px]">
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
                  <input value={search} onChange={e => setSearch(e.target.value)}
                    placeholder="Buscar SKU, produto ou NF..."
                    type="search"
                    name="portal-mov-search"
                    autoComplete="off"
                    data-lpignore="true"
                    data-1p-ignore
                    className="w-full pl-7 pr-3 py-2 border border-line rounded-lg text-sm bg-surface text-t1 outline-none focus:ring-2 focus:ring-violet-500" />
                </div>
                {isMobile ? (
                  <button
                    onClick={() => setMovFiltersOpen(true)}
                    className="relative flex items-center gap-1.5 px-3 py-2 text-xs text-t3 bg-surface-2 border border-line rounded-lg flex-shrink-0"
                  >
                    <SlidersHorizontal size={13} />
                    Filtros
                    {movFiltersActive && (
                      <span className="absolute -top-1.5 -right-1.5 w-2.5 h-2.5 rounded-full bg-violet-500" />
                    )}
                  </button>
                ) : (
                  <>
                    {/* Filtro tipo */}
                    <select
                      value={movTypeFilter}
                      onChange={e => setMovTypeFilter(e.target.value as '' | 'Entrada' | 'Saída')}
                      className="px-3 py-2 rounded-lg text-sm border border-line bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500"
                    >
                      <option value="">Todos os tipos</option>
                      <option value="Entrada">Entrada</option>
                      <option value="Saída">Saída</option>
                    </select>
                    {sellerId && (
                      <button
                        onClick={() => { inventoryApi.exportMovementsCsv(sellerId, movDateFrom || undefined, movDateTo || undefined); toast.success('Export iniciado'); }}
                        className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all border border-line text-t3 hover:text-t1 hover:bg-surface-2 hover:border-line-strong"
                      >
                        <Download size={14} />
                        Exportar CSV
                      </button>
                    )}
                  </>
                )}
                <span className="text-xs text-t4 ml-auto">{filteredMovements.length} registros</span>
              </div>

              {/* Filtros das movimentações (desktop; no mobile fica na folha "Filtros") */}
              {!isMobile && (
              <div className="flex flex-col gap-2.5 bg-surface/60 border border-line-soft rounded-xl px-4 py-3">
                {/* Presets + datas */}
                <div className="flex gap-2 flex-wrap items-center">
                  <CalendarDays size={14} className="text-violet-400 flex-shrink-0" />
                  {([['Hoje', 0], ['7d', 7], ['30d', 30], ['90d', 90], ['12m', 365], ['Tudo', 'all']] as const).map(([l, v]) => (
                    <Chip key={l} active={false} onClick={() => setMovPreset(v)}>{l}</Chip>
                  ))}
                  <span className="w-px h-4 bg-line mx-1" />
                  <input type="date" value={movDateFrom} onChange={e => setMovDateFrom(e.target.value)}
                    className="border border-line rounded-lg px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-violet-500 text-t2 bg-surface-2" />
                  <span className="text-xs text-t4">até</span>
                  <input type="date" value={movDateTo} onChange={e => setMovDateTo(e.target.value)}
                    className="border border-line rounded-lg px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-violet-500 text-t2 bg-surface-2" />
                </div>
                {/* Natureza + NF + quantidade */}
                <div className="flex gap-2 flex-wrap items-center">
                  {movNatures.length > 0 && (
                    <select
                      value={movNature}
                      onChange={e => setMovNature(e.target.value)}
                      className="border border-line rounded-lg px-2.5 py-1.5 text-xs bg-surface-2 text-t2 outline-none focus:ring-2 focus:ring-violet-500"
                    >
                      <option value="">Todas as naturezas</option>
                      {movNatures.map(n => <option key={n} value={n}>{n}</option>)}
                    </select>
                  )}
                  <span className="w-px h-4 bg-line mx-1" />
                  <Chip active={movNfMode === 'com'} onClick={() => setMovNfMode(v => v === 'com' ? '' : 'com')}>Com NF</Chip>
                  <Chip active={movNfMode === 'sem'} onClick={() => setMovNfMode(v => v === 'sem' ? '' : 'sem')}>Sem NF</Chip>
                  <span className="w-px h-4 bg-line mx-1" />
                  <input
                    value={movNf}
                    onChange={e => setMovNf(e.target.value)}
                    placeholder="NF nº"
                    inputMode="numeric"
                    className="w-28 border border-line rounded-lg px-2.5 py-1.5 text-xs bg-surface-2 text-t2 outline-none focus:ring-2 focus:ring-violet-500"
                  />
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-t4">Qtd ≥</span>
                    <input
                      value={movMinQty}
                      onChange={e => setMovMinQty(e.target.value.replace(/[^\d]/g, ''))}
                      placeholder="0"
                      inputMode="numeric"
                      className="w-16 border border-line rounded-lg px-2.5 py-1.5 text-xs bg-surface-2 text-t2 outline-none focus:ring-2 focus:ring-violet-500"
                    />
                  </div>
                  {movFiltersActive && (
                    <button onClick={clearMovFilters} className="text-[11px] text-t4 hover:text-bad underline ml-1">
                      Limpar filtros
                    </button>
                  )}
                </div>
              </div>
              )}

              {isMobile ? (
                <div className="space-y-2">
                  {filteredMovements.length > 0 ? movShown.map((m: any, i: number) => {
                    const isIn = m.movement_type === 'Entrada';
                    return (
                      <div key={m.id ?? i} className="p-3 rounded-xl border border-line-soft bg-surface">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-medium text-t1 truncate">{m.product_name}</span>
                          <span className={`text-base font-bold tabular-nums flex-shrink-0 ${isIn ? 'text-ok' : 'text-bad'}`}>
                            {isIn ? '+' : '-'}{m.quantity}
                          </span>
                        </div>
                        <p className="text-[11px] font-mono text-t4 mt-0.5">{m.sku}</p>
                        <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                          <span className={`text-[10px] px-2 py-0.5 rounded-full font-semibold ${isIn ? 'bg-ok-soft text-ok' : 'bg-bad-soft text-bad'}`}>
                            {m.movement_type}
                          </span>
                          <span className="text-[11px] text-t4">
                            {m.movement_date ? format(new Date(m.movement_date + 'T00:00:00'), 'dd/MM/yy') : '—'}
                          </span>
                          {m.nf_number && (
                            <span className="text-[11px] font-mono text-t5">NF {m.nf_number}</span>
                          )}
                        </div>
                        {m.observation && (
                          <p className="text-[11px] text-t4 mt-1.5 break-words">{m.observation}</p>
                        )}
                      </div>
                    );
                  }) : (
                    <p className="text-center text-sm text-t4 py-10">Nenhuma movimentação encontrada</p>
                  )}
                  {movHasMore && (
                    <div ref={movSentinelRef} className="py-4 text-center text-xs text-t4">
                      exibindo {movShown.length.toLocaleString('pt-BR')} de {filteredMovements.length.toLocaleString('pt-BR')} — role para carregar mais
                    </div>
                  )}
                </div>
              ) : (
              <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
                <table className="w-full">
                  <thead>
                    <tr className="bg-surface-2 border-b border-line-soft">
                      {([
                        { label: 'Data',    col: 'movement_date' },
                        { label: 'Data NF', col: 'nf_date' },
                        { label: 'SKU',     col: 'sku' },
                        { label: 'Produto', col: 'product_name' },
                        { label: 'Tipo',    col: 'movement_type' },
                        { label: 'Qtd',     col: 'quantity' },
                        { label: 'NF',      col: null },
                        { label: 'Observação', col: null },
                      ] as { label: string; col: string | null }[]).map(({ label, col }) => (
                        <th
                          key={label}
                          className={`text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3 ${col ? 'cursor-pointer hover:text-t2 select-none' : ''}`}
                          onClick={() => {
                            if (!col) return;
                            setMovSort(s => s.col === col
                              ? { col, dir: s.dir === 'asc' ? 'desc' : 'asc' }
                              : { col, dir: col === 'movement_date' ? 'desc' : 'asc' });
                          }}
                        >
                          <span className="flex items-center gap-1">
                            {label}
                            {col && movSort.col === col && (
                              <span className="text-violet-400">{movSort.dir === 'asc' ? '↑' : '↓'}</span>
                            )}
                          </span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMovements.length > 0 ? movShown.map((m: any, i: number) => (
                      <tr key={m.id ?? i} className="border-b border-line-soft hover:bg-surface-2">
                        <td className="py-2.5 px-3 text-xs text-t3">
                          {m.movement_date ? format(new Date(m.movement_date + 'T00:00:00'), 'dd/MM/yy') : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-xs text-t3">
                          {m.nf_date ? format(new Date(m.nf_date + 'T00:00:00'), 'dd/MM/yy') : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-xs font-mono text-violet-300/80">{m.sku}</td>
                        <td className="py-2.5 px-3 text-sm text-t2 max-w-xs truncate">{m.product_name}</td>
                        <td className="py-2.5 px-3">
                          <span className={`text-xs font-semibold ${m.movement_type === 'Entrada' ? 'text-ok' : 'text-bad'}`}>
                            {m.movement_type}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-sm font-bold text-t1">
                          {m.movement_type === 'Entrada' ? '+' : '-'}{m.quantity}
                        </td>
                        <td className="py-2.5 px-3 text-xs font-mono text-t4">{m.nf_number || '—'}</td>
                        <td className="py-2.5 px-3 text-xs text-t3 max-w-sm whitespace-normal break-words">{m.observation || '—'}</td>
                      </tr>
                    )) : (
                      <tr><td colSpan={8} className="text-center text-sm text-t4 py-10">Nenhuma movimentação encontrada</td></tr>
                    )}
                  </tbody>
                </table>
                {movHasMore && <div ref={movSentinelRef} className="h-1" />}
                <div className="px-4 py-2.5 border-t border-line-soft text-xs text-t4">
                  {movHasMore
                    ? `exibindo ${movShown.length.toLocaleString('pt-BR')} de ${filteredMovements.length.toLocaleString('pt-BR')} — role para carregar mais`
                    : `${filteredMovements.length.toLocaleString('pt-BR')} movimentação(ões)`}
                </div>
              </div>
              )}
            </>
          )}

        </div>
      </main>

      {/* Abas inferiores (mobile) */}
      {isMobile && (
        <nav
          className="flex flex-shrink-0 border-t bg-sidebar border-brand-line"
          style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        >
          {navItems.map(({ id, label, icon: Icon }) => {
            const isActive = tab === id;
            const showDot = id === 'stock' && expiryHasPending;
            return (
              <button
                key={id}
                onClick={() => { setTab(id); setSearch(''); }}
                className="relative flex-1 flex flex-col items-center gap-1 py-2 text-[10px]"
                style={{ color: isActive ? 'rgb(var(--brand))' : 'rgb(var(--t4))' }}
              >
                <Icon size={18} />
                {label}
                {showDot && (
                  <span className="absolute top-1.5 right-4 w-2 h-2 rounded-full" style={{ background: 'rgb(var(--bad))' }} />
                )}
              </button>
            );
          })}
        </nav>
      )}
      </div>

      {showValuesModal && (
        <ValuesSheetModal onClose={() => setShowValuesModal(false)} onSuccess={() => refetchStock()} />
      )}

      {/* ── Modal de detalhe do SKU ─────────────────────────────────────────── */}
      {selectedSku && sellerId && (
        <SkuDetailModal
          sellerId={sellerId}
          sku={selectedSku}
          onClose={() => setSelectedSku(null)}
        />
      )}

      {/* Folha de filtros de movimentações (mobile) */}
      {isMobile && (
        <BottomSheet open={movFiltersOpen} onClose={() => setMovFiltersOpen(false)} title="Filtros">
          <div className="space-y-4">
            <div>
              <label className="block text-xs text-t4 mb-1.5">Tipo</label>
              <select
                value={movTypeFilter}
                onChange={e => setMovTypeFilter(e.target.value as '' | 'Entrada' | 'Saída')}
                className="w-full border border-line rounded-lg px-3 py-2 text-sm bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500"
              >
                <option value="">Todos os tipos</option>
                <option value="Entrada">Entrada</option>
                <option value="Saída">Saída</option>
              </select>
            </div>
            {movNatures.length > 0 && (
              <div>
                <label className="block text-xs text-t4 mb-1.5">Natureza</label>
                <select
                  value={movNature}
                  onChange={e => setMovNature(e.target.value)}
                  className="w-full border border-line rounded-lg px-3 py-2 text-sm bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500"
                >
                  <option value="">Todas as naturezas</option>
                  {movNatures.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
            )}
            <div>
              <label className="block text-xs text-t4 mb-1.5">Nota fiscal</label>
              <div className="flex items-center gap-1.5 flex-wrap">
                <Chip active={movNfMode === 'com'} onClick={() => setMovNfMode(v => v === 'com' ? '' : 'com')}>Com NF</Chip>
                <Chip active={movNfMode === 'sem'} onClick={() => setMovNfMode(v => v === 'sem' ? '' : 'sem')}>Sem NF</Chip>
                <input
                  value={movNf}
                  onChange={e => setMovNf(e.target.value)}
                  placeholder="NF nº"
                  inputMode="numeric"
                  className="flex-1 min-w-[100px] border border-line rounded-lg px-3 py-2 text-sm bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs text-t4 mb-1.5">Quantidade mínima</label>
              <input
                value={movMinQty}
                onChange={e => setMovMinQty(e.target.value.replace(/[^\d]/g, ''))}
                placeholder="0"
                inputMode="numeric"
                className="w-full border border-line rounded-lg px-3 py-2 text-sm bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500"
              />
            </div>
            <div>
              <label className="block text-xs text-t4 mb-1.5">Período</label>
              <div className="flex items-center gap-1.5 flex-wrap mb-2">
                {([['Hoje', 0], ['7d', 7], ['30d', 30], ['90d', 90], ['12m', 365], ['Tudo', 'all']] as const).map(([l, v]) => (
                  <Chip key={l} active={false} onClick={() => setMovPreset(v)}>{l}</Chip>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <input type="date" value={movDateFrom} onChange={e => setMovDateFrom(e.target.value)}
                  className="flex-1 border border-line rounded-lg px-3 py-2 text-sm bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500" />
                <span className="text-t5 text-xs">→</span>
                <input type="date" value={movDateTo} onChange={e => setMovDateTo(e.target.value)}
                  className="flex-1 border border-line rounded-lg px-3 py-2 text-sm bg-surface text-t2 outline-none focus:ring-2 focus:ring-violet-500" />
              </div>
            </div>
            <div className="flex gap-2 pt-1">
              {movFiltersActive && (
                <button
                  onClick={clearMovFilters}
                  className="flex-1 py-2.5 text-sm text-t3 border border-line rounded-xl hover:bg-surface-2 transition"
                >
                  Limpar
                </button>
              )}
              <button
                onClick={() => setMovFiltersOpen(false)}
                className="flex-1 py-2.5 text-sm font-semibold text-t1 bg-violet-600 rounded-xl hover:bg-violet-500 transition"
              >
                Ver {filteredMovements.length} registro(s)
              </button>
            </div>
            {sellerId && (
              <button
                onClick={() => { inventoryApi.exportMovementsCsv(sellerId, movDateFrom || undefined, movDateTo || undefined); toast.success('Export iniciado'); setMovFiltersOpen(false); }}
                className="w-full flex items-center justify-center gap-2 py-2.5 text-sm rounded-xl border border-line text-t2 hover:text-t1 hover:bg-surface-2 transition"
              >
                <Download size={14} />
                Exportar CSV
              </button>
            )}
          </div>
        </BottomSheet>
      )}
    </div>
  );
}
