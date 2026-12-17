/**
 * WMS Kiwkiw - Trilha de Auditoria
 *
 * Duas abas:
 *  1. "Bipagens" — ScanningLog: cada scan com horário, operador, resultado
 *  2. "Ações do Sistema" — AuditLog: TODAS as ações (cadastros, uploads,
 *     mudanças de estoque, interrupções, configurações, etc.)
 */

import { useEffect, useState } from 'react';
import { useQuery } from 'react-query';
import {
  Shield, Search, CheckCircle, XCircle, Activity,
  Package, Users, Box, Upload, AlertTriangle, FileDown,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { scanningApi, cadastrosApi } from '../api';
import { format } from 'date-fns';
import { todayBrasiliaStr } from '../timezone';
import FulfillmentLoader from '../components/FulfillmentLoader';
import { useDelayedLoading } from '../hooks/useDelayedLoading';

// ── Mapa de ícone/cor por tipo de entidade (aba Sistema) ─────────────────────
const ENTITY_CONFIG: Record<string, { icon: React.ReactNode; color: string; label: string }> = {
  Product:       { icon: <Package size={12} />,      color: 'text-violet-400',  label: 'Produto' },
  Kit:           { icon: <Box size={12} />,           color: 'text-warn',   label: 'Kit' },
  Seller:        { icon: <Users size={12} />,         color: 'text-info',    label: 'Seller' },
  User:          { icon: <Users size={12} />,         color: 'text-ok',    label: 'Usuário' },
  StockMovement: { icon: <Activity size={12} />,      color: 'text-ok', label: 'Estoque' },
  Order:         { icon: <AlertTriangle size={12} />, color: 'text-bad',     label: 'Pedido' },
  PickingSession:{ icon: <Upload size={12} />,        color: 'text-warn',  label: 'Sessão' },
};

const ACTION_COLOR: Record<string, string> = {
  CREATE:          'bg-ok-soft text-ok border-ok/20',
  UPDATE:          'bg-info-soft text-info border-info/20',
  DELETE:          'bg-bad-soft text-bad border-bad/20',
  MANUAL_MOVEMENT: 'bg-violet-900/40 text-violet-300 border-violet-500/20',
  EDIT_MOVEMENT:   'bg-warn-soft text-warn border-warn/20',
  BULK_UPLOAD:     'bg-ok-soft text-ok border-ok/20',
  INTERRUPT:       'bg-bad-soft text-bad border-bad/20',
  CONFIG_UPDATE:   'bg-warn-soft text-warn border-warn/20',
};

/**
 * Adia um valor até a digitação parar. A busca da aba Bipagens vai ao servidor
 * (é a única forma de achar algo que está fora da página aberta), e sem isso
 * cada tecla dispararia uma requisição.
 */
function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}


// ── Subcomponente: aba Bipagens ───────────────────────────────────────────────
/**
 * Todos os filtros (data, seller, transportadora, operador e busca) são aplicados
 * no SERVIDOR e se combinam. Isso não é detalhe de implementação: a lista é
 * paginada, então filtrar no navegador acharia apenas dentro da página aberta e
 * devolveria "nenhum registro" para uma NF que existe na página seguinte.
 *
 * Os KPIs e a Produtividade leem o mesmo recorte — os totais vêm do servidor,
 * senão exibiriam sempre o tamanho da página em vez do total do período.
 */
function ScanAuditTab() {
  const [dateFrom, setDateFrom] = useState(todayBrasiliaStr());
  const [dateTo, setDateTo]     = useState(todayBrasiliaStr());
  const [operatorId, setOperatorId] = useState('');
  const [sellerId, setSellerId] = useState('');
  const [carrier, setCarrier]   = useState('');
  const [search, setSearch]     = useState('');
  const [page, setPage]         = useState(1);
  const [exporting, setExporting] = useState(false);

  const isAdmin = (() => { try { return JSON.parse(localStorage.getItem('wms_user') || '{}').role === 'admin'; } catch { return false; } })();

  // A busca agora vai ao servidor: sem o atraso, cada tecla dispararia uma
  // requisição. 500ms é o tempo de parar de digitar, não de pensar.
  const debouncedSearch = useDebouncedValue(search, 500);

  // Filtro novo => volta para a primeira página. Sem isto, quem estivesse na
  // página 7 e filtrasse um seller com 2 páginas veria uma tela vazia e
  // concluiria que aquele seller não teve bipagem nenhuma.
  useEffect(() => {
    setPage(1);
  }, [dateFrom, dateTo, operatorId, sellerId, carrier, debouncedSearch]);

  const filterParams = {
    date_from: dateFrom,
    date_to: dateTo,
    operator_id: operatorId || undefined,
    seller_id: sellerId || undefined,
    carrier: carrier || undefined,
    search: debouncedSearch || undefined,
  };

  const { data, isLoading, isFetching } = useQuery(
    ['audit', filterParams, page],
    () => scanningApi.auditLog({ ...filterParams, page }).then(r => r.data),
    { keepPreviousData: true },
  );

  const rows: any[]  = data?.rows ?? [];
  const total        = data?.total ?? 0;
  const totalPages   = data?.total_pages ?? 1;
  const currentPage  = data?.page ?? page;
  const showScanLoader = useDelayedLoading(isLoading, 150);

  const { data: users = [] } = useQuery('users', () => cadastrosApi.users().then(r => r.data), { enabled: isAdmin });

  // Só sellers ativos (decisão de 31/08/2026). A chave 'sellers' é a mesma das
  // telas que veem apenas ativos — não usar ['sellers','all'], que traz inativos.
  const { data: sellers = [] } = useQuery('sellers', () => cadastrosApi.sellers().then(r => r.data));

  // A lista de transportadoras acompanha data e seller: escolhendo um seller,
  // sobram só as transportadoras dele, o que evita montar uma combinação vazia.
  const { data: carriers = [] } = useQuery(
    ['audit-carriers', dateFrom, dateTo, sellerId],
    () => scanningApi.auditLogCarriers({
      date_from: dateFrom,
      date_to: dateTo,
      seller_id: sellerId || undefined,
    }).then(r => r.data),
  );

  // Se a transportadora escolhida sumir da lista (por troca de seller/período),
  // o <select> cairia em branco exibindo "Todas" enquanto o filtro segue ativo.
  useEffect(() => {
    if (carrier && (carriers as any[]).length > 0
        && !(carriers as any[]).some((c: any) => c.value === carrier)) {
      setCarrier('');
    }
  }, [carriers, carrier]);

  const { data: productivity = [] } = useQuery(
    ['productivity', filterParams],
    () => scanningApi.productivity(filterParams).then(r => r.data),
  );

  const successCount = data?.total_ok ?? 0;
  const errorCount   = data?.total_errors ?? 0;

  const hasFilters = !!(operatorId || sellerId || carrier || search);

  const handleExport = async () => {
    setExporting(true);
    try {
      await scanningApi.exportAuditLogCsv(filterParams);
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Falha ao gerar o CSV');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Filtros */}
      <div className="bg-surface rounded-xl border border-line-soft p-4 flex flex-wrap gap-3">
        <div>
          <label className="block text-xs text-t3 mb-1">De</label>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Até</label>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div className="min-w-[180px]">
          <label className="block text-xs text-t3 mb-1">Seller</label>
          <select value={sellerId} onChange={e => setSellerId(e.target.value)}
            className="w-full border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todos</option>
            {(sellers as any[]).map((s: any) => (
              <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>
            ))}
          </select>
        </div>
        <div className="min-w-[190px]">
          <label className="block text-xs text-t3 mb-1">Transportadora</label>
          <select value={carrier} onChange={e => setCarrier(e.target.value)}
            className="w-full border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todas</option>
            {(carriers as any[]).map((c: any) => (
              <option
                key={c.value}
                value={c.value}
                /* Grafias juntadas por maiúscula/minúscula — o title explica por
                   que o número é maior do que a grafia exibida sugere. */
                title={c.variants?.length ? `Inclui: ${c.variants.join(' · ')}` : undefined}
              >
                {c.label}{c.variants?.length ? ' *' : ''} ({c.total})
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Operador</label>
          <select value={operatorId} onChange={e => setOperatorId(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todos</option>
            {(users as any[]).filter((u: any) => u.role === 'operator').map((u: any) => (
              <option key={u.id} value={u.id}>{u.name}</option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs text-t3 mb-1">Buscar</label>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="SKU, NF, código, operador..."
              className="w-full pl-7 pr-3 py-2 border border-line rounded-lg text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
              style={{ background: 'rgb(var(--surface-2))' }} />
          </div>
        </div>
        {hasFilters && (
          <div className="flex items-end">
            <button
              onClick={() => { setOperatorId(''); setSellerId(''); setCarrier(''); setSearch(''); }}
              className="text-xs text-violet-400 hover:underline whitespace-nowrap pb-2.5"
            >
              Limpar filtros
            </button>
          </div>
        )}
      </div>

      {/* KPIs — do período inteiro, não da página aberta */}
      <div className="grid grid-cols-3 gap-4">
        <div className="bg-surface rounded-xl border border-line-soft p-4 flex items-center gap-3">
          <Shield size={20} className="text-t3" />
          <div><p className="text-xs text-t3">Total Registros</p><p className="text-2xl font-bold text-t1">{total}</p></div>
        </div>
        <div className="bg-surface rounded-xl border border-line-soft p-4 flex items-center gap-3">
          <CheckCircle size={20} className="text-violet-400" />
          <div><p className="text-xs text-t3">Bipagens OK</p><p className="text-2xl font-bold text-violet-400">{successCount}</p></div>
        </div>
        <div className="bg-surface rounded-xl border border-line-soft p-4 flex items-center gap-3">
          <XCircle size={20} className="text-bad" />
          <div><p className="text-xs text-t3">Erros</p><p className="text-2xl font-bold text-bad">{errorCount}</p></div>
        </div>
      </div>

      {/* Produtividade por operador — mesmo recorte dos filtros acima */}
      {(productivity as any[]).length > 0 && (
        <div className="bg-surface rounded-xl border border-line-soft p-5">
          <h2 className="text-sm font-semibold text-t2 mb-4">Produtividade por Operador</h2>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-surface-2 border-b border-line-soft">
                  {['Operador', 'Total Bipagens', 'Total Itens'].map(h => (
                    <th key={h} className="text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2 px-3">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(productivity as any[]).map((p: any, i) => (
                  <tr key={i} className="border-b border-line-soft hover:bg-surface-2">
                    <td className="py-2.5 px-3 text-sm font-medium text-t1">{p.operator}</td>
                    <td className="py-2.5 px-3 text-sm text-t3 text-right">{p.total_scans}</td>
                    <td className="py-2.5 px-3 text-sm text-violet-400 font-medium text-right">{p.total_items}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Log detalhado */}
      <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
        <div className="p-4 border-b border-line-soft flex items-center justify-between gap-3 flex-wrap">
          <h2 className="text-sm font-semibold text-t2">Log Detalhado de Bipagens</h2>
          <div className="flex items-center gap-3">
            <span className="text-xs text-t4">
              {total} {total === 1 ? 'registro' : 'registros'}
              {isFetching && <span className="text-t5"> · atualizando...</span>}
            </span>
            <button
              onClick={handleExport}
              disabled={exporting || total === 0}
              title="Exporta TODAS as linhas do filtro atual, sem o limite da tela"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-violet-600 hover:bg-violet-500 text-t1 disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
            >
              <FileDown size={13} />
              {exporting ? 'Gerando...' : 'Exportar CSV'}
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-surface-2 border-b border-line-soft">
                {['Horário', 'Operador', 'Cliente', 'Transportadora', 'NF', 'SKU', 'Código Bipado', 'Qtd', 'Status', 'Mensagem'].map(h => (
                  <th key={h} className="text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr><td colSpan={10}><div className="relative min-h-[160px]"><FulfillmentLoader show={showScanLoader} title="Preparando as bipagens" /></div></td></tr>
              ) : rows.length > 0 ? rows.map((l: any, i: number) => (
                <tr key={l.id ?? i} className={`border-b border-line-soft hover:bg-surface-2 ${l.is_error ? 'bg-bad-soft' : l.is_interrupted ? 'bg-warn-soft' : ''}`}>
                  <td className="py-2 px-3 text-xs font-mono text-t3 whitespace-nowrap">{l.timestamp}</td>
                  <td className="py-2 px-3 text-sm text-t2">{l.operator || '—'}</td>
                  <td className="py-2 px-3 text-xs text-t3">{l.seller_name || '—'}</td>
                  <td className="py-2 px-3 text-xs text-t3">{l.carrier || '—'}</td>
                  <td className="py-2 px-3 text-xs font-mono text-t3">{l.order_nf}</td>
                  <td className="py-2 px-3 text-xs font-mono text-t3">{l.sku || '—'}</td>
                  <td className="py-2 px-3 text-xs font-mono text-t3">{l.barcode}</td>
                  <td className="py-2 px-3 text-sm text-t3 text-right">{l.quantity ?? 1}</td>
                  <td className="py-2 px-3">
                    {l.is_error ? (
                      <span className="inline-flex items-center gap-1 text-xs text-bad"><XCircle size={11} /> Erro</span>
                    ) : l.is_interrupted ? (
                      <span className="inline-flex items-center gap-1 text-xs text-warn">⚠ Interrompido</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs text-violet-400"><CheckCircle size={11} /> OK</span>
                    )}
                  </td>
                  <td className="py-2 px-3 text-xs text-t4 max-w-[200px] truncate" title={l.error_message || ''}>{l.error_message || '—'}</td>
                </tr>
              )) : (
                <tr><td colSpan={10} className="text-center py-10">
                  <Shield size={28} className="text-t5 mx-auto mb-2" />
                  <p className="text-sm text-t4">Nenhum registro encontrado para os filtros selecionados</p>
                </td></tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Paginação */}
        {totalPages > 1 && (
          <div className="p-3 border-t border-line-soft flex items-center justify-between gap-3 flex-wrap">
            <span className="text-xs text-t4">
              Página {currentPage} de {totalPages}
            </span>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() => setPage(1)}
                disabled={currentPage <= 1}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-line text-t3 hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                « Primeira
              </button>
              <button
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={currentPage <= 1}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-line text-t3 hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                ‹ Anterior
              </button>
              <button
                onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                disabled={currentPage >= totalPages}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-line text-t3 hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                Próxima ›
              </button>
              <button
                onClick={() => setPage(totalPages)}
                disabled={currentPage >= totalPages}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-line text-t3 hover:bg-surface-2 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
              >
                Última »
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


// ── Subcomponente: aba Pedidos Interrompidos (admin only) ────────────────────
function InterruptedOrdersTab() {
  const [dateFrom, setDateFrom] = useState(todayBrasiliaStr());
  const [dateTo, setDateTo]     = useState(todayBrasiliaStr());
  const [unitId, setUnitId]     = useState('');
  const [sellerId, setSellerId] = useState('');
  const [operatorId, setOperatorId] = useState('');
  const [search, setSearch] = useState('');

  const { data: logs = [], isLoading } = useQuery(
    ['interrupted-orders', dateFrom, dateTo, unitId, sellerId, operatorId],
    () => scanningApi.interruptedOrders({
      date_from: dateFrom,
      date_to: dateTo,
      unit_id: unitId || undefined,
      seller_id: sellerId || undefined,
      operator_id: operatorId || undefined,
    }).then(r => r.data),
    { keepPreviousData: true }
  );
  const showInterruptedLoader = useDelayedLoading(isLoading, 150);

  const { data: units = [] } = useQuery('units-audit', () => cadastrosApi.units().then(r => r.data));
  const { data: sellers = [] } = useQuery(['sellers', 'all'], () => cadastrosApi.sellers(false).then(r => r.data));
  const { data: users = [] } = useQuery('users-audit', () => cadastrosApi.users().then(r => r.data));

  const filtered = (logs as any[]).filter((l: any) =>
    !search ||
    l.order_nf?.includes(search) ||
    l.order_customer?.toLowerCase().includes(search.toLowerCase()) ||
    l.seller_name?.toLowerCase().includes(search.toLowerCase()) ||
    l.operator?.toLowerCase().includes(search.toLowerCase()) ||
    l.reason?.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-5">
      {/* Filtros */}
      <div className="bg-surface rounded-xl border border-line-soft p-4 flex flex-wrap gap-3">
        <div>
          <label className="block text-xs text-t3 mb-1">De</label>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Até</label>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Unidade</label>
          <select value={unitId} onChange={e => setUnitId(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todas</option>
            {(units as any[]).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Seller</label>
          <select value={sellerId} onChange={e => setSellerId(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todos</option>
            {(sellers as any[]).map((s: any) => <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Operador</label>
          <select value={operatorId} onChange={e => setOperatorId(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todos</option>
            {(users as any[]).filter((u: any) => u.role === 'operator').map((u: any) => (
              <option key={u.id} value={u.id}>{u.name}</option>
            ))}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs text-t3 mb-1">Buscar</label>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="NF, cliente, seller, operador, motivo..."
              className="w-full pl-7 pr-3 py-2 border border-line rounded-lg text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
              style={{ background: 'rgb(var(--surface-2))' }} />
          </div>
        </div>
      </div>

      {/* KPI */}
      <div className="bg-surface rounded-xl border border-line-soft p-4 flex items-center gap-3 w-fit">
        <AlertTriangle size={20} className="text-warn" />
        <div><p className="text-xs text-t3">Total Interrompidos</p><p className="text-2xl font-bold text-warn">{filtered.length}</p></div>
      </div>

      {/* Log */}
      <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
        <div className="p-4 border-b border-line-soft flex items-center justify-between">
          <h2 className="text-sm font-semibold text-t2">Pedidos Interrompidos</h2>
          <span className="text-xs text-t4">{filtered.length} registros</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-surface-2 border-b border-line-soft">
                {['Horário', 'NF', 'Cliente', 'Seller', 'Unidade', 'Operador', 'Motivo'].map(h => (
                  <th key={h} className="text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr><td colSpan={7}><div className="relative min-h-[160px]"><FulfillmentLoader show={showInterruptedLoader} title="Preparando os interrompidos" /></div></td></tr>
              ) : filtered.length > 0 ? filtered.map((l: any, i: number) => (
                <tr key={i} className="border-b border-line-soft hover:bg-surface-2 bg-warn-soft">
                  <td className="py-2 px-3 text-xs font-mono text-t3 whitespace-nowrap">{l.timestamp}</td>
                  <td className="py-2 px-3 text-xs font-mono text-t3">{l.order_nf}</td>
                  <td className="py-2 px-3 text-sm text-t2">{l.order_customer || '—'}</td>
                  <td className="py-2 px-3 text-xs text-t3">{l.seller_name || '—'}</td>
                  <td className="py-2 px-3 text-xs text-t3">{l.unit_name || '—'}</td>
                  <td className="py-2 px-3 text-sm text-t2">{l.operator || '—'}</td>
                  <td className="py-2 px-3 text-xs text-t3 max-w-xs truncate" title={l.reason}>{l.reason || '—'}</td>
                </tr>
              )) : (
                <tr><td colSpan={7} className="text-center py-10">
                  <AlertTriangle size={28} className="text-t5 mx-auto mb-2" />
                  <p className="text-sm text-t4">Nenhum pedido interrompido para os filtros selecionados</p>
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}


// ── Subcomponente: aba Status das NFs ────────────────────────────────────────
/**
 * Lista NF a NF de um seller: quais já foram bipadas/finalizadas e quais não.
 * Filtra pela data de UPLOAD (imported_at), igual ao Dashboard — não pela data da NF.
 * Seller é obrigatório e o intervalo é limitado a 7 dias: sem isso a consulta
 * varre orders/order_items/scanning_logs de um período longo de uma vez só.
 */
const NF_STATUS_MAX_DAYS = 7;

/** Cor da linha/badge conforme o prefixo numérico da situação vinda do backend. */
function situacaoStyle(situacao: string): { badge: string; row: string } {
  if (situacao.startsWith('1')) return { badge: 'bg-violet-900/40 text-violet-300 border-violet-500/20', row: '' };
  if (situacao.startsWith('2')) return { badge: 'bg-warn-soft text-warn border-warn/20', row: 'bg-warn-soft' };
  if (situacao.startsWith('3')) return { badge: 'bg-info-soft text-info border-info/20', row: 'bg-info-soft' };
  return { badge: 'bg-bad-soft text-bad border-bad/20', row: 'bg-bad-soft' };
}

function NfStatusTab() {
  const [dateFrom, setDateFrom] = useState(todayBrasiliaStr());
  const [dateTo, setDateTo]     = useState(todayBrasiliaStr());
  const [sellerId, setSellerId] = useState('');
  const [exporting, setExporting] = useState(false);

  const { data: sellers = [] } = useQuery('sellers', () => cadastrosApi.sellers().then(r => r.data));

  // Diferença em dias entre as duas datas (T00:00:00 evita o parse como UTC)
  const diffDays = Math.round(
    (new Date(`${dateTo}T00:00:00`).getTime() - new Date(`${dateFrom}T00:00:00`).getTime()) / 86400000
  );
  const rangeError =
    diffDays < 0
      ? 'A data final não pode ser anterior à data inicial.'
      : diffDays > NF_STATUS_MAX_DAYS - 1
        ? `Intervalo máximo de ${NF_STATUS_MAX_DAYS} dias. Reduza o período.`
        : '';

  const canQuery = !!sellerId && !rangeError;

  const { data, isLoading, error } = useQuery(
    ['nf-status', sellerId, dateFrom, dateTo],
    () => scanningApi.nfStatus({ seller_id: sellerId, date_from: dateFrom, date_to: dateTo }).then(r => r.data),
    { enabled: canQuery, keepPreviousData: true }
  );

  const rows: any[] = data?.rows ?? [];
  const showNfStatusLoader = useDelayedLoading(isLoading, 150);

  const handleExport = async () => {
    if (!canQuery) return;
    setExporting(true);
    try {
      await scanningApi.exportNfStatusCsv({ seller_id: sellerId, date_from: dateFrom, date_to: dateTo });
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Falha ao gerar o CSV');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Filtros */}
      <div className="bg-surface rounded-xl border border-line-soft p-4 flex flex-wrap gap-3">
        <div>
          <label className="block text-xs text-t3 mb-1">De</label>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Até</label>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div className="min-w-[220px]">
          <label className="block text-xs text-t3 mb-1">Seller <span className="text-bad">*</span></label>
          <select value={sellerId} onChange={e => setSellerId(e.target.value)}
            className="w-full border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Selecione...</option>
            {(sellers as any[]).map((s: any) => (
              <option key={s.id} value={s.id}>{s.trade_name || s.name}</option>
            ))}
          </select>
        </div>
      </div>

      {rangeError && (
        <div className="bg-bad-soft border border-bad/25 rounded-xl px-4 py-3 flex items-center gap-2">
          <AlertTriangle size={15} className="text-bad shrink-0" />
          <p className="text-sm text-bad">{rangeError}</p>
        </div>
      )}

      {data?.truncated && (
        <div className="bg-warn-soft border border-warn/25 rounded-xl px-4 py-3 flex items-center gap-2">
          <AlertTriangle size={15} className="text-warn shrink-0" />
          <p className="text-sm text-warn">
            Mostrando as primeiras {data.limit} NFs de {data.total}. O CSV sai igual à tela —
            reduza o intervalo de datas para exportar a lista completa.
          </p>
        </div>
      )}

      {/* Lista */}
      <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
        <div className="p-4 border-b border-line-soft flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-t2">Status das NFs</h2>
          <div className="flex items-center gap-3">
            <span className="text-xs text-t4">{rows.length} registros</span>
            <button
              onClick={handleExport}
              disabled={!canQuery || exporting || rows.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-violet-600 hover:bg-violet-500 text-t1 disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
            >
              <FileDown size={13} />
              {exporting ? 'Gerando...' : 'Exportar CSV'}
            </button>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-surface-2 border-b border-line-soft">
                {['NF', 'Situação', 'Cliente Final', 'Transportadora', 'Itens Previstos',
                  'Itens Bipados', 'Último Scan', 'Operador', 'Chave DANFE', 'Data NF',
                  'Importado em', 'Sessão', 'Status Bruto', 'Hora Bipagem'].map(h => (
                  <th key={h} className="text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3 whitespace-nowrap">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {!sellerId ? (
                <tr><td colSpan={14} className="text-center py-10">
                  <Package size={28} className="text-t5 mx-auto mb-2" />
                  <p className="text-sm text-t4">Selecione um seller para consultar</p>
                </td></tr>
              ) : rangeError ? (
                /* Sem isso a tabela seguiria exibindo o resultado do filtro
                   anterior, que alguem poderia mandar ao cliente como se fosse
                   do periodo novo. */
                <tr><td colSpan={14} className="text-center py-10">
                  <AlertTriangle size={28} className="text-bad/50 mx-auto mb-2" />
                  <p className="text-sm text-t4">Ajuste o período para ver o resultado</p>
                </td></tr>
              ) : error ? (
                <tr><td colSpan={14} className="text-center py-10">
                  <AlertTriangle size={28} className="text-bad/50 mx-auto mb-2" />
                  <p className="text-sm text-bad">
                    {(error as any)?.response?.data?.detail || 'Falha ao carregar a lista'}
                  </p>
                </td></tr>
              ) : isLoading ? (
                <tr><td colSpan={14}><div className="relative min-h-[160px]"><FulfillmentLoader show={showNfStatusLoader} title="Preparando o status das NFs" /></div></td></tr>
              ) : rows.length > 0 ? rows.map((r: any) => {
                const st = situacaoStyle(r.situacao || '');
                return (
                  <tr key={r.order_id} className={`border-b border-line-soft hover:bg-surface-2 ${st.row}`}>
                    <td className="py-2 px-3 text-xs font-mono text-t2 whitespace-nowrap">{r.nf}</td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold border ${st.badge}`}>
                        {r.situacao}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-sm text-t2">{r.cliente_final || '—'}</td>
                    <td className="py-2 px-3 text-xs text-t3">{r.transportadora || '—'}</td>
                    <td className="py-2 px-3 text-sm text-t3 text-right">{r.itens_previstos}</td>
                    <td className="py-2 px-3 text-sm text-violet-400 font-medium text-right">{r.itens_bipados}</td>
                    <td className="py-2 px-3 text-xs font-mono text-t3 whitespace-nowrap">{r.ultimo_scan || '—'}</td>
                    <td className="py-2 px-3 text-sm text-t2">{r.operador || '—'}</td>
                    <td className="py-2 px-3 text-[11px] font-mono text-t4">{r.chave_danfe || '—'}</td>
                    <td className="py-2 px-3 text-xs text-t3 whitespace-nowrap">{r.data_nf || '—'}</td>
                    <td className="py-2 px-3 text-xs font-mono text-t3 whitespace-nowrap">{r.importado_em || '—'}</td>
                    <td className="py-2 px-3 text-xs font-mono text-t4 text-right">{r.sessao ?? '—'}</td>
                    <td className="py-2 px-3 text-[11px] font-mono text-t4">{r.status_bruto}</td>
                    <td className="py-2 px-3 text-xs font-mono text-t3 whitespace-nowrap">{r.hora_bipagem || '—'}</td>
                  </tr>
                );
              }) : (
                <tr><td colSpan={14} className="text-center py-10">
                  <Package size={28} className="text-t5 mx-auto mb-2" />
                  <p className="text-sm text-t4">Nenhuma NF encontrada para os filtros selecionados</p>
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}


// ── Subcomponente: aba Ações do Sistema ──────────────────────────────────────
function SystemAuditTab() {
  const [dateFrom, setDateFrom] = useState(todayBrasiliaStr());
  const [dateTo, setDateTo]     = useState(todayBrasiliaStr());
  const [entityType, setEntityType] = useState('');
  const [action, setAction]     = useState('');
  const [userId, setUserId]     = useState('');
  const [search, setSearch]     = useState('');

  const { data: logs = [], isLoading } = useQuery(
    ['system-audit', dateFrom, dateTo, entityType, action, userId],
    () => scanningApi.systemAuditLog({
      date_from: dateFrom,
      date_to: dateTo,
      entity_type: entityType || undefined,
      action: action || undefined,
      user_id: userId || undefined,
    }).then(r => r.data),
    { keepPreviousData: true }
  );
  const showSystemLoader = useDelayedLoading(isLoading, 150);

  const { data: users = [] } = useQuery('users-audit', () => cadastrosApi.users().then(r => r.data));

  const filtered = (logs as any[]).filter((l: any) =>
    !search ||
    l.detail?.toLowerCase().includes(search.toLowerCase()) ||
    l.entity_type?.toLowerCase().includes(search.toLowerCase()) ||
    l.action?.toLowerCase().includes(search.toLowerCase()) ||
    l.user?.toLowerCase().includes(search.toLowerCase())
  );

  const ENTITY_TYPES = ['Product', 'Kit', 'Seller', 'User', 'StockMovement', 'Order', 'PickingSession'];
  const ACTIONS      = ['CREATE', 'UPDATE', 'DELETE', 'MANUAL_MOVEMENT', 'EDIT_MOVEMENT', 'BULK_UPLOAD', 'INTERRUPT', 'CONFIG_UPDATE'];

  return (
    <div className="space-y-5">
      {/* Filtros */}
      <div className="bg-surface rounded-xl border border-line-soft p-4 flex flex-wrap gap-3">
        <div>
          <label className="block text-xs text-t3 mb-1">De</label>
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Até</label>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }} />
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Entidade</label>
          <select value={entityType} onChange={e => setEntityType(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todas</option>
            {ENTITY_TYPES.map(t => <option key={t} value={t}>{ENTITY_CONFIG[t]?.label ?? t}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Ação</label>
          <select value={action} onChange={e => setAction(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todas</option>
            {ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs text-t3 mb-1">Usuário</label>
          <select value={userId} onChange={e => setUserId(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
            style={{ background: 'rgb(var(--surface-2))' }}>
            <option value="">Todos</option>
            {(users as any[]).map((u: any) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="block text-xs text-t3 mb-1">Buscar</label>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Detalhe, entidade, usuário..."
              className="w-full pl-7 pr-3 py-2 border border-line rounded-lg text-sm outline-none focus:ring-2 focus:ring-violet-500 text-t1"
              style={{ background: 'rgb(var(--surface-2))' }} />
          </div>
        </div>
      </div>

      {/* Sumário */}
      <div className="grid grid-cols-4 gap-4">
        {ENTITY_TYPES.slice(0, 4).map(et => {
          const count = filtered.filter((l: any) => l.entity_type === et).length;
          const cfg = ENTITY_CONFIG[et];
          return (
            <div key={et} className="bg-surface rounded-xl border border-line-soft p-3 flex items-center gap-3">
              <span className={cfg?.color ?? 'text-t4'}>{cfg?.icon}</span>
              <div>
                <p className="text-[10px] text-t4 uppercase">{cfg?.label ?? et}</p>
                <p className={`text-xl font-bold ${cfg?.color ?? 'text-t1'}`}>{count}</p>
              </div>
            </div>
          );
        })}
      </div>

      {/* Log */}
      <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
        <div className="p-4 border-b border-line-soft flex items-center justify-between">
          <h2 className="text-sm font-semibold text-t2">Log de Ações do Sistema</h2>
          <span className="text-xs text-t4">{filtered.length} registros</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr className="bg-surface-2 border-b border-line-soft">
                {['Horário', 'Usuário', 'Entidade', 'Ação', 'Detalhe'].map(h => (
                  <th key={h} className="text-left text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr><td colSpan={5}><div className="relative min-h-[160px]"><FulfillmentLoader show={showSystemLoader} title="Preparando o log do sistema" /></div></td></tr>
              ) : filtered.length > 0 ? filtered.map((l: any, i: number) => {
                const cfg = ENTITY_CONFIG[l.entity_type] ?? {};
                const actionCls = ACTION_COLOR[l.action] ?? 'bg-surface-2 text-t3 border-line';
                return (
                  <tr key={i} className="border-b border-line-soft hover:bg-surface-2">
                    <td className="py-2 px-3 text-xs font-mono text-t3 whitespace-nowrap">{l.timestamp}</td>
                    <td className="py-2 px-3 text-sm text-t2">{l.user ?? '—'}</td>
                    <td className="py-2 px-3">
                      <span className={`inline-flex items-center gap-1 text-xs ${(cfg as any).color ?? 'text-t3'}`}>
                        {(cfg as any).icon}
                        {(cfg as any).label ?? l.entity_type}
                        {l.entity_id && <span className="text-t5 font-mono"> #{l.entity_id}</span>}
                      </span>
                    </td>
                    <td className="py-2 px-3">
                      <span className={`inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold border ${actionCls}`}>
                        {l.action}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-xs text-t3 max-w-xs truncate" title={l.detail}>{l.detail || '—'}</td>
                  </tr>
                );
              }) : (
                <tr><td colSpan={5} className="text-center py-10">
                  <Activity size={28} className="text-t5 mx-auto mb-2" />
                  <p className="text-sm text-t4">Nenhuma ação registrada para os filtros selecionados</p>
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}


// ── Página principal ──────────────────────────────────────────────────────────
export default function AuditPage() {
  const [activeTab, setActiveTab] = useState<'scans' | 'interrupted' | 'nf-status' | 'system'>('scans');

  const isAdmin = (() => { try { return JSON.parse(localStorage.getItem('wms_user') || '{}').role === 'admin'; } catch { return false; } })();

  const tabs = [
    { key: 'scans' as const,  label: '📋 Bipagens',              desc: 'Cada scan com operador e horário' },
    ...(isAdmin ? [{ key: 'interrupted' as const, label: '⚠️ Pedidos Interrompidos', desc: 'Histórico de interrupções com motivo' }] : []),
    { key: 'nf-status' as const, label: '📦 Status das NFs',     desc: 'Por seller: quais NFs foram bipadas e quais não' },
    { key: 'system' as const, label: '🗂 Ações do Sistema',       desc: 'Cadastros, uploads, estoque e configurações' },
  ];

  return (
    <div className="p-6 space-y-6">
      {/* Cabeçalho */}
      <div>
        <h1 className="text-xl font-bold text-t1">Trilha de Auditoria</h1>
        <p className="text-sm text-t3 mt-0.5">
          Registro completo de todas as ações do sistema — bipagens, cadastros, uploads, estoque e mais
        </p>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-line-soft">
        {tabs.map(tab => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={`px-5 py-3 text-sm font-medium transition-all border-b-2 -mb-px ${
              activeTab === tab.key
                ? 'text-t1 border-violet-500'
                : 'text-t4 border-transparent hover:text-t2'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Conteúdo */}
      {activeTab === 'scans'       && <ScanAuditTab />}
      {activeTab === 'interrupted' && isAdmin && <InterruptedOrdersTab />}
      {activeTab === 'nf-status'   && <NfStatusTab />}
      {activeTab === 'system'      && <SystemAuditTab />}
    </div>
  );
}
