/**
 * WMS Kiwkiw - Aba "SKUs não bipados" do Portal do Seller (Dez/2026)
 * ===================================================================
 * SKUs que o operador marcou, ao interromper uma NF de saída, como
 * "Código de barras sem leitura" ou "Produto sem código de barras".
 * Somente leitura. Dados desde 03/11/2026.
 *
 *   - Por SKU:   TODOS os produtos ativos do seller (zero nos sem ocorrência).
 *   - Detalhado: uma linha por marcação (NF x SKU x tipo), sem operador.
 *
 * Filtros (busca, período, tipo, ordenação) — período e tipo vão ao servidor;
 * busca e ordenação são no cliente. A lista detalhada renderiza capada e
 * carrega mais ao rolar (mesmo padrão de Movimentações).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'react-query';
import { ScanBarcode, List as ListIcon, Search } from 'lucide-react';
import { sellerUnscannedApi, UnscannedKind } from '../api';
import { todayBrasiliaStr } from '../timezone';

const FLOOR = '2026-11-03';
const PAGE = 300;

type Period = '7d' | '30d' | 'month' | 'all' | 'custom';
type SortKey = 'sku_asc' | 'sku_desc' | 'name_asc' | 'unid_desc' | 'unid_asc' | 'nfs_desc' | 'nfs_asc';

const SORTS: { value: SortKey; label: string }[] = [
  { value: 'sku_asc', label: 'SKU (A–Z)' },
  { value: 'sku_desc', label: 'SKU (Z–A)' },
  { value: 'name_asc', label: 'Produto (A–Z)' },
  { value: 'unid_desc', label: 'Unidades (maior)' },
  { value: 'unid_asc', label: 'Unidades (menor)' },
  { value: 'nfs_desc', label: 'NFs (maior)' },
  { value: 'nfs_asc', label: 'NFs (menor)' },
];

const KIND_LABEL: Record<string, string> = { SEM_LEITURA: 'Sem leitura', SEM_CODIGO: 'Sem código' };

const inputCls = 'px-2.5 py-1.5 border border-line rounded-lg text-sm text-t2 outline-none focus:ring-2 focus:ring-violet-500 placeholder-t5';
const inputStyle = { background: 'rgb(var(--surface-2))' };

// Aritmética de datas em UTC de ponta a ponta (sem fuso local) — AAAA-MM-DD.
function shiftDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}
const brDate = (iso: string) => iso.split('-').reverse().join('/');
const brDateTime = (iso: string | null) => {
  if (!iso) return '—';
  const [d, t] = iso.split('T');
  return `${brDate(d)}${t ? ' ' + t.slice(0, 5) : ''}`;
};
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`px-3 py-1.5 rounded-full text-xs font-medium border transition ${
        active ? 'bg-violet-600 border-violet-600 text-white' : 'border-line text-t3 hover:bg-surface-2'
      }`}
    >
      {children}
    </button>
  );
}

export default function SellerUnscannedTab({ sellerId }: { sellerId: number }) {
  const [view, setView] = useState<'sku' | 'detail'>('sku');
  const [period, setPeriod] = useState<Period>('7d');
  const [custFrom, setCustFrom] = useState(FLOOR);
  const [custTo, setCustTo] = useState(todayBrasiliaStr());
  const [kind, setKind] = useState<UnscannedKind | ''>('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('sku_asc');
  const [visible, setVisible] = useState(PAGE);

  const today = todayBrasiliaStr();
  const range = useMemo(() => {
    let from = shiftDays(today, -6);
    let to = today;
    if (period === '30d') from = shiftDays(today, -29);
    else if (period === 'month') from = today.slice(0, 8) + '01';
    else if (period === 'all') from = FLOOR;
    else if (period === 'custom') { from = custFrom; to = custTo; }
    if (from < FLOOR) from = FLOOR;
    return { from, to };
  }, [period, today, custFrom, custTo]);

  const params = { date_from: range.from, date_to: range.to, kind, seller_id: sellerId };

  const summaryQ = useQuery(
    ['seller-unscanned-summary', sellerId, range.from, range.to, kind],
    () => sellerUnscannedApi.summary(params).then(r => r.data),
    { enabled: view === 'sku', keepPreviousData: true },
  );
  const detailQ = useQuery(
    ['seller-unscanned-detail', sellerId, range.from, range.to, kind],
    () => sellerUnscannedApi.detail(params).then(r => r.data),
    { enabled: view === 'detail', keepPreviousData: true },
  );

  const q = norm(search.trim());

  const skuRows = useMemo(() => {
    let rows = (summaryQ.data?.rows ?? []).filter(r => !q || norm(r.sku).includes(q) || norm(r.product_name).includes(q));
    const cmp: Record<SortKey, (a: any, b: any) => number> = {
      sku_asc: (a, b) => a.sku.localeCompare(b.sku, 'pt-BR', { numeric: true }),
      sku_desc: (a, b) => b.sku.localeCompare(a.sku, 'pt-BR', { numeric: true }),
      name_asc: (a, b) => a.product_name.localeCompare(b.product_name, 'pt-BR'),
      unid_desc: (a, b) => b.unidades - a.unidades,
      unid_asc: (a, b) => a.unidades - b.unidades,
      nfs_desc: (a, b) => b.nfs - a.nfs,
      nfs_asc: (a, b) => a.nfs - b.nfs,
    };
    rows = [...rows].sort(cmp[sort]);
    return rows;
  }, [summaryQ.data, q, sort]);

  const detailRows = useMemo(
    () => (detailQ.data?.rows ?? []).filter(r =>
      !q || norm(r.sku).includes(q) || norm(r.product_name).includes(q) || norm(String(r.nf_number)).includes(q)),
    [detailQ.data, q],
  );

  useEffect(() => { setVisible(PAGE); }, [view, period, custFrom, custTo, kind, search, sort]);

  const shown = detailRows.slice(0, visible);
  const hasMore = detailRows.length > visible;
  const sentinel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!hasMore || !sentinel.current) return;
    const io = new IntersectionObserver(es => {
      if (es.some(e => e.isIntersecting)) setVisible(v => v + PAGE);
    }, { rootMargin: '600px' });
    io.observe(sentinel.current);
    return () => io.disconnect();
  }, [hasMore, shown.length]);

  const loading = view === 'sku' ? summaryQ.isLoading : detailQ.isLoading;
  const error = view === 'sku' ? summaryQ.isError : detailQ.isError;

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-warn/30 bg-warn-soft/30 px-4 py-3 text-xs text-t2">
        Produtos que o operador marcou como <b>sem código de barras</b> ou <b>com código sem leitura</b> ao
        interromper ou concluir um pedido. Dados desde 03/11/2026.
      </div>

      {/* Alternador */}
      <div className="inline-flex rounded-lg border border-line overflow-hidden">
        {([['sku', 'Por SKU', ScanBarcode], ['detail', 'Detalhado', ListIcon]] as const).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => setView(id)}
            className={`flex items-center gap-1.5 px-4 py-2 text-sm font-medium transition ${
              view === id ? 'bg-violet-600 text-white' : 'text-t3 hover:bg-surface-2'
            }`}
          >
            <Icon size={14} /> {label}
          </button>
        ))}
      </div>

      {/* Filtros */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap gap-2 items-center">
          <div className="relative flex-1 min-w-[12rem] max-w-sm">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-t4" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder={view === 'sku' ? 'Buscar SKU ou produto' : 'Buscar NF, SKU ou produto'}
              className={`${inputCls} w-full pl-8`}
              style={inputStyle}
            />
          </div>
          {view === 'sku' && (
            <select value={sort} onChange={e => setSort(e.target.value as SortKey)} className={inputCls} style={inputStyle}>
              {SORTS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {([['7d', '7 dias'], ['30d', '30 dias'], ['month', 'Mês atual'], ['all', 'Tudo desde 03/11'], ['custom', 'Outro período']] as const).map(([v, l]) => (
            <Chip key={v} active={period === v} onClick={() => setPeriod(v)}>{l}</Chip>
          ))}
        </div>
        {period === 'custom' && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-t3">
            De
            <input type="date" min={FLOOR} max={today} value={custFrom} onChange={e => setCustFrom(e.target.value || FLOOR)} className={inputCls} style={inputStyle} />
            até
            <input type="date" min={FLOOR} max={today} value={custTo} onChange={e => setCustTo(e.target.value || today)} className={inputCls} style={inputStyle} />
          </div>
        )}
        <div className="flex flex-wrap gap-1.5 items-center">
          <span className="text-xs text-t4 mr-1">Tipo:</span>
          {([['', 'Todos'], ['SEM_CODIGO', 'Sem código'], ['SEM_LEITURA', 'Sem leitura']] as const).map(([v, l]) => (
            <Chip key={v || 'all'} active={kind === v} onClick={() => setKind(v as UnscannedKind | '')}>{l}</Chip>
          ))}
          <span className="text-xs text-t4 ml-2">
            {brDate(range.from)} a {brDate(range.to)}
          </span>
        </div>
      </div>

      {loading && <p className="text-center text-sm text-t4 py-10">Carregando…</p>}
      {error && <p className="text-center text-sm text-bad py-10">Não foi possível carregar. Tente novamente.</p>}

      {/* Por SKU */}
      {view === 'sku' && !loading && !error && (
        <div className="bg-surface rounded-xl border border-line-soft overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="bg-surface-2 border-b border-line-soft">
                  {['SKU', 'Produto'].map(h => (
                    <th key={h} className="text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3 text-left">{h}</th>
                  ))}
                  {([['NFs', 'nfs_desc', 'nfs_asc'], ['Unidades não bipadas', 'unid_desc', 'unid_asc']] as const).map(([h, desc, asc]) => {
                    const active = sort === desc || sort === asc;
                    return (
                      <th key={h} className="text-right py-2.5 px-3">
                        <button
                          type="button"
                          onClick={() => setSort(sort === desc ? asc : sort === asc ? 'sku_asc' : desc)}
                          title="Clique: maior → menor, menor → maior, voltar"
                          className={`text-[11px] font-semibold uppercase tracking-wide inline-flex items-center gap-1 hover:text-violet-400 ${active ? 'text-violet-400' : 'text-t3'}`}
                        >
                          {h}{sort === desc ? ' ↓' : sort === asc ? ' ↑' : ' ↕'}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {skuRows.length > 0 ? skuRows.map(r => (
                  <tr key={r.sku} className="border-b border-line-soft hover:bg-surface-2">
                    <td className="py-2 px-3 text-sm font-mono text-t2">{r.sku}</td>
                    <td className="py-2 px-3 text-sm text-t1 break-words">{r.product_name}</td>
                    <td className={`py-2 px-3 text-sm text-right tabular-nums ${r.nfs ? 'text-t1 font-medium' : 'text-t5'}`}>{r.nfs}</td>
                    <td className={`py-2 px-3 text-sm text-right tabular-nums ${r.unidades ? 'text-warn font-semibold' : 'text-t5'}`}>{r.unidades}</td>
                  </tr>
                )) : (
                  <tr><td colSpan={4} className="text-center text-sm text-t4 py-10">Nenhum SKU encontrado</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="px-4 py-2.5 border-t border-line-soft text-xs text-t4">
            {skuRows.length.toLocaleString('pt-BR')} de {(summaryQ.data?.rows.length ?? 0).toLocaleString('pt-BR')} SKUs
          </div>
        </div>
      )}

      {/* Detalhado */}
      {view === 'detail' && !loading && !error && (
        <>
          <div className="hidden md:block bg-surface rounded-xl border border-line-soft overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="bg-surface-2 border-b border-line-soft">
                    {['NF', 'Data', 'SKU', 'Produto', 'Tipo', 'Qtd NF', 'Bipada', 'Status da NF'].map((h, i) => (
                      <th key={h} className={`text-[11px] font-semibold text-t3 uppercase tracking-wide py-2.5 px-3 ${i === 5 || i === 6 ? 'text-right' : 'text-left'}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shown.length > 0 ? shown.map(r => (
                    <tr key={r.id} className="border-b border-line-soft hover:bg-surface-2">
                      <td className="py-2 px-3 text-sm font-mono text-t2">{r.nf_number}</td>
                      <td className="py-2 px-3 text-sm text-t3 whitespace-nowrap">{brDateTime(r.date)}</td>
                      <td className="py-2 px-3 text-sm font-mono text-t2">{r.sku}</td>
                      <td className="py-2 px-3 text-sm text-t1 break-words">{r.product_name}</td>
                      <td className="py-2 px-3 text-sm text-t2 whitespace-nowrap">{KIND_LABEL[r.kind] ?? r.kind}</td>
                      <td className="py-2 px-3 text-sm text-right tabular-nums text-t2">{r.qty_expected}</td>
                      <td className="py-2 px-3 text-sm text-right tabular-nums text-t2">{r.qty_scanned}</td>
                      <td className="py-2 px-3 text-sm text-t2 whitespace-nowrap">{r.order_status}</td>
                    </tr>
                  )) : (
                    <tr><td colSpan={8} className="text-center text-sm text-t4 py-10">Nenhuma marcação no período</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="md:hidden space-y-2">
            {shown.length > 0 ? shown.map(r => (
              <div key={r.id} className="p-3 rounded-xl border border-line-soft bg-surface">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-mono font-medium text-t1">NF {r.nf_number}</span>
                  <span className="text-[11px] text-t4">{brDateTime(r.date)}</span>
                </div>
                <p className="text-xs font-mono text-t2 mt-1">{r.sku}</p>
                <p className="text-sm text-t1 break-words">{r.product_name}</p>
                <p className="text-[11px] text-t3 mt-1">
                  {KIND_LABEL[r.kind] ?? r.kind} · NF {r.qty_expected} · bipada {r.qty_scanned} · {r.order_status}
                </p>
              </div>
            )) : (
              <p className="text-center text-sm text-t4 py-10">Nenhuma marcação no período</p>
            )}
          </div>

          {hasMore && (
            <div ref={sentinel} className="py-3 text-center text-xs text-t4">
              exibindo {shown.length.toLocaleString('pt-BR')} de {detailRows.length.toLocaleString('pt-BR')} — role para carregar mais
            </div>
          )}
          <p className="text-xs text-t4">
            {detailRows.length.toLocaleString('pt-BR')} marcaç{detailRows.length === 1 ? 'ão' : 'ões'}
            {detailQ.data?.truncated ? ` (mostrando as ${detailQ.data.rows.length.toLocaleString('pt-BR')} mais recentes de ${detailQ.data.total.toLocaleString('pt-BR')})` : ''}
          </p>
        </>
      )}
    </div>
  );
}
