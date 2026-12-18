/**
 * WMS Kiwkiw - Cliente da API
 * Centraliza todas as chamadas HTTP para o backend FastAPI.
 */

import axios, { AxiosInstance, AxiosError, AxiosProgressEvent } from 'axios';

// URL base da API (configurável via variável de ambiente)
const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';

// Instância do Axios com configurações padrão
const api: AxiosInstance = axios.create({
  baseURL: API_BASE,
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Interceptor de request: injeta token JWT
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('wms_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Interceptor de response: trata erros globais
api.interceptors.response.use(
  (response) => response,
  (error: AxiosError) => {
    if (error.response?.status === 401) {
      localStorage.removeItem('wms_token');
      localStorage.removeItem('wms_user');
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);


// ============================================================
// HELPERS
// ============================================================

/** Download autenticado via Axios (envia Bearer token). Fallback para window.open caso falhe. */
/** Com `body`, baixa por POST (filtros grandes demais para a URL). */
async function downloadAuthenticatedFile(url: string, fallbackFilename: string, body?: unknown): Promise<void> {
  const config = { responseType: 'blob' as const, timeout: 60000 };
  const response = body === undefined ? await api.get(url, config) : await api.post(url, body, config);
  const disposition: string = response.headers['content-disposition'] ?? '';
  const match = disposition.match(/filename="?([^"]+)"?/);
  const filename = match ? match[1] : fallbackFilename;
  const blobUrl = window.URL.createObjectURL(new Blob([response.data]));
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.URL.revokeObjectURL(blobUrl);
}

// ============================================================
// TYPES
// ============================================================

export interface User {
  id: number;
  name: string;
  email: string;
  role: 'admin' | 'manager' | 'operator' | 'client';
  unit_id: number | null;
  seller_id: number | null;
  seller_ids?: number[] | null;
  seller_scope?: 'sellers' | 'unit';
}

export interface LoginResponse {
  access_token: string;
  token_type: string;
  role: string;
  user_id: number;
  name: string;
  unit_id: number | null;
  seller_id: number | null;
}

export interface DashboardChecks {
  transport: boolean;
  separation: boolean;
  planning: boolean;
  stock: boolean;
  products_registered: boolean;
  all_ok: boolean;
  missing_products: string[];
  missing_carriers?: any[];
  pending_carrier_sessions?: { session_id: number; count: number }[];
}

export interface DashboardStats {
  today: string;
  date_from?: string;
  date_to?: string;
  is_range?: boolean;
  total_orders_today: number;
  orders_completed: number;
  orders_pending: number;
  orders_scanning: number;
  completion_rate: number;
  active_sessions: number;
  units_summary: UnitSummary[];
  sellers_with_orders: SellerSummary[];
  recent_scans: RecentScan[];
  alerts: Alert[];
  // Extended fields used in cockpit
  checks?: DashboardChecks;
  sellers_no_orders?: SellerSummary[];
  sessions_today?: PickingSession[];
  operators_summary?: Array<{
    operator_id: number;
    operator_name: string;
    scans: number;
    orders_touched: number;
    orders_completed: number;
  }>;
  orders_no_operator?: number;
}

export interface UnitSummary {
  unit_id: number;
  unit_name: string;
  total: number;
  completed: number;
  pct: number;
}

export interface SellerSummary {
  seller_id: number;
  seller_name: string;
  total: number;
  completed: number;
  pct: number;
}

export interface RecentScan {
  timestamp: string;
  operator: string;
  sku: string;
  order_nf: string;
}

export interface Alert {
  type: 'info' | 'warning' | 'error';
  message: string;
}

export interface Order {
  id: number;
  nf_number: string;
  customer_name: string;
  order_date: string;
  seller_id: number;
  seller_name: string;
  unit_id: number;
  carrier: string;
  status: string;
  expedition_date: string | null;
  nature: string;
  danfe_key: string;
  for_billing: boolean;
  imported_at: string;
  session_id?: number | null;
  // null = a NF ainda não baixou estoque (falta transportadora ou produto
  // cadastrado). O estoque baixa na importação desde 06/08/2026.
  stock_applied_at?: string | null;
  // Hora Bipagem (17/12/2026): quando virou Concluído/Interrompido. Vazio = traço.
  completed_at?: string | null;
  items: OrderItem[];
}

export interface OrderItem {
  id: number;
  sku: string;
  product_name: string;
  quantity: number;
  is_kit_component: boolean;
  original_kit_sku: string | null;
  scanned_qty: number;
}

/** Uma linha da conferência final de entrada: o que a NF diz x o que foi contado. */
export interface EntryConferenceLine {
  sku: string;
  product_name: string;
  expected: number;
  counted: number;
  /** contado - esperado. Negativo = faltou, positivo = veio a mais. */
  diff: number;
  status: 'ok' | 'over' | 'short' | 'missing';
  /** Só no modo "lançar pela NF" (admin): o que foi bipado e será DESCARTADO. */
  scanned?: number;
}

/** Correção da contagem de um SKU feita na conferência (vale só ao confirmar). */
export interface EntryAdjustment {
  sku: string;
  counted: number;
  reason: string;
}

/** Resposta de POST /scanning/orders/{id}/finalize-entry (preview e confirmação). */
export interface EntryConference {
  success: boolean;
  confirmed: boolean;
  order_id: number;
  nf_number: string;
  lines: EntryConferenceLine[];
  divergent_count: number;
  total_expected: number;
  total_counted: number;
  /** true no modo "lançar pela NF sem bipar" (admin). */
  from_nf?: boolean;
  /** Só na confirmação: */
  message?: string;
  stock_applied?: boolean;
  stock_skipped_reason?: string | null;
}

export interface PickingSession {
  id: number;
  session_date: string;
  unit_id: number;
  seller_id: number | null;
  status: string;
  total_orders: number;
  completed_orders: number;
  check_transport: boolean;
  check_separation: boolean;
  check_planning: boolean;
  check_stock: boolean;
  all_checks_ok: boolean;
  file_type?: 'Entrada' | 'Saída' | string;
  for_billing?: boolean;
  source_file?: string | null;
  created_at?: string;
  sellers?: string[];
  unit_name?: string;
}

export interface SessionCard {
  card_id: string;
  session_id: number;
  seller_id: number | null;
  seller_name: string;
  session_date: string;
  created_at: string | null;
  /** Pendência de dia anterior, mostrada no topo quando o filtro é "Hoje". */
  carried_over?: boolean;
  unit_id: number;
  source_file: string | null;
  total_orders: number;
  completed_orders: number;
  status: string;
  all_checks_ok: boolean;
  file_type?: string;
  pending_carrier_orders?: number;
  // NFs fora do manuseio por falta de produto cadastrado — impossíveis de
  // bipar (sem produto não há barcode). Não entram em total_orders.
  held_orders?: number;
  held_only?: boolean;
  // SKUs sem produto cadastrado deste card (um por seller+sku) — alimenta o
  // botão "Cadastrar produto" no card de Manuseios.
  held_skus?: { sku: string; product_name: string | null; nf_number: string }[];
  // Subconjuntos de held_orders por motivo (13/09/2026) — held_orders é a
  // UNIÃO dos dois, então o badge certo usa a contagem específica.
  missing_product_orders?: number;
  discontinued_orders?: number;
  discontinued_skus?: { sku: string; nf_number: string }[];
  /**
   * Conferências de ENTRADA pausadas neste card. Já contadas em
   * pending_orders — a NF pausada continua EM ABERTO; isto é só o badge.
   */
  paused_orders?: number;
  /** NFs do card de ENTRADA (vazia na saída), já ordenadas pelo servidor. */
  nfs?: { order_id: number; nf_number: string; situation: 'scanning' | 'paused' | 'open' | 'held' | 'done' }[];
  /** Busca por NF (?nf=): NFs do card que casaram. */
  nf_matches?: { order_id: number; nf_number: string; situation: NfMatchSituation }[];
  /** NF cancelada/inativa cujo seller ficou sem card — só para o aviso. */
  orphan?: boolean;
}

export type NfMatchSituation =
  'open' | 'scanning' | 'paused' | 'held' | 'completed' | 'interrupted' | 'cancelled' | 'inactive';

export interface DuplicateOrderInfo {
  nf_number: string;
  seller_name: string;
  existing_order_id: number | null;
  existing_session_id: number | null;
  existing_imported_at: string | null;
  existing_nf_number?: string | null;
  existing_status?: string | null;
  existing_items?: { sku: string; quantity: number }[];
  new_items?: { sku: string; quantity: number }[];
  items_match?: boolean | null;
}

export interface InactiveSellerInfo {
  seller_id: number;
  seller_name: string;
  nf_numbers: string[];
}

export interface UnmatchedSellerInfo {
  seller_name: string;
  nf_numbers: string[];
}

export interface MissingSkuLineInfo {
  nf_number: string;
  seller_name: string;
  customer_name: string | null;
  product_name: string | null;
}

export interface MissingCarrierOrderInfo {
  order_id: number;
  session_id: number;
  nf_number: string;
  seller_name: string;
  customer_name: string | null;
}

export type SellerLinkDecision =
  | { action: 'create'; unit_id: number }
  | { action: 'link'; seller_id: number };

// ── Baixa de estoque na importação (06/08/2026) ───────────────────────────
// O estoque deixou de ser sensibilizado na bipagem: baixa no fim do import,
// NF a NF. NF sem transportadora ou com SKU sem produto cadastrado fica
// pendente e baixa sozinha quando a pendência é resolvida.

export interface NegativeStockInfo {
  seller_id: number;
  seller_name: string | null;
  sku: string;
  product_name: string | null;
  current_stock: number;        // posição DEPOIS da baixa
  applied_qty: number;          // delta assinado desta importação
  was_negative_before: boolean;
}

export interface PendingStockOrderInfo {
  order_id: number;
  nf_number: string;
  seller_id: number;
  seller_name: string | null;
  customer_name: string | null;
  missing_carrier: boolean;
  missing_skus: string[];
  // SKUs descontinuados travando esta NF (14/09/2026) — diferente de
  // missing_skus: o SKU já tem produto, só está bloqueado de propósito.
  discontinued_skus: string[];
  // true = nada bloqueia mais essa NF, mas ela nunca foi reaplicada — ver
  // POST /orders/pending-stock/retry (19/08/2026).
  can_apply: boolean;
}

export interface MissingProductInfo {
  seller_id: number;
  seller_name: string | null;
  sku: string;
  product_name: string | null;
  nf_numbers: string[];
}

export interface DiscontinuedStockInfo {
  seller_id: number;
  seller_name: string | null;
  sku: string;
  nf_numbers: string[];
}

export interface StockApplyReport {
  applied_orders: number;
  pending_orders: PendingStockOrderInfo[];
  missing_products: MissingProductInfo[];
  discontinued_products?: DiscontinuedStockInfo[];
  negatives: NegativeStockInfo[];
}

// Resolução em lote das pendências que seguram a baixa (10/08/2026).
// Subir arquivo é o core da operação — resolver NF a NF trava o dia inteiro.

export interface BatchCarrierResult {
  updated: number;
  stock_applied: number;
  still_pending: number;
  negatives: NegativeStockInfo[];
}

export interface SkuResolutionItem {
  seller_id: number;
  sku: string;
  action: 'create' | 'link';
  name?: string;
  barcode_seller?: string;
  target_product_id?: number;
}

export interface BatchSkuResult {
  created: number;
  linked: number;
  reactivated: number;
  orders_relinked: number;
  stock_applied: number;
  negatives: NegativeStockInfo[];
}

export interface ImportResult {
  success: boolean;
  message: string;
  session_id: number | null;
  total_rows: number;
  orders_imported: number;
  orders_with_kits: number;
  errors: string[];
  warnings: string[];
  requires_confirmation: boolean;
  duplicates: DuplicateOrderInfo[];
  inactive_sellers: InactiveSellerInfo[];
  unmatched_sellers: UnmatchedSellerInfo[];
  missing_carrier_orders: MissingCarrierOrderInfo[];
  missing_sku_lines: MissingSkuLineInfo[];
  stock: StockApplyReport | null;
}

export interface ImportProgressInfo {
  found: boolean;
  processed: number;
  total: number;
  done: boolean;
  success: boolean | null;
}

export interface ScanRequest {
  session_id: number;
  order_id: number;
  barcode: string;
  operator_id: number;
  /** Unidades bipadas de uma vez. O backend só aceita > 1 em NF de entrada. */
  quantity?: number;
}

export interface ScanResponse {
  success: boolean;
  message: string;
  /** "ok" | "error" | "order_complete" | "session_complete" | "awaiting_box" (saída 100% bipada, falta caixa) | ... */
  status: string;
  sku: string | null;
  product_name: string | null;
  items_remaining: number;
  order_progress: any | null;
  /** Quanto ESTE bipe passou do previsto na NF (só ocorre em entrada). 0 = normal. */
  over_quantity?: number;
}

export interface Product {
  id: number;
  seller_id: number;
  seller_name: string | null;
  sku: string;
  name: string;
  barcode_seller: string | null;
  unit_value: number;
  box_type: string | null;
  is_input: boolean;
  active: boolean;
}

export interface StockPosition {
  sku: string;
  product_name: string;
  initial_stock: number;
  total_in: number;
  total_out: number;
  current_stock: number;
  unit_value: number;
  level: string;
  updated_at: string;
}


// ============================================================
// AUTH
// ============================================================

export const authApi = {
  login: (email: string, password: string) =>
    api.post<LoginResponse>('/auth/login', { email, password }),
  me: () => api.get<User>('/auth/me'),
  changePassword: (currentPassword: string, newPassword: string) =>
    api.post('/auth/change-password', { current_password: currentPassword, new_password: newPassword }),
};


// ============================================================
// DASHBOARD
// ============================================================

export const dashboardApi = {
  master: (params?: { target_date?: string; date_from?: string; date_to?: string; unit_id?: number }) =>
    api.get<DashboardStats>('/dashboard/master', { params }),
  seller: (params?: { date_from?: string; date_to?: string; seller_id?: number }) =>
    api.get('/dashboard/seller', { params }),
  availableDates: (limit = 30) =>
    api.get<string[]>('/dashboard/available-dates', { params: { limit } }),

  // Aba "Dashboard" do portal do seller (escopo pelo token, sem seller_id)
  sellerAnalytics: (params?: { date_from?: string; date_to?: string }) =>
    api.get<SellerAnalytics>('/dashboard/seller/analytics', { params }),
  sellerTopSkus: (params?: { date_from?: string; date_to?: string; limit?: number }) =>
    api.get<SellerTopSkus>('/dashboard/seller/top-skus', { params }),
};

export interface SellerAnalytics {
  seller_id: number;
  today: {
    date: string;
    date_from: string;
    date_to: string;
    total: number;
    completed: number;
    interrupted: number;
    pending: number;
  };
  orders_per_day: { date: string; count: number }[];
  nfs_per_month: { month: string; count: number }[];
  stock_summary: { alto: number; medio: number; baixo: number; sem_saida: number; ruptura: number; total_skus: number };
  rupture_soon: { sku: string; product_name: string; current_stock: number; days_remaining: number }[];
}

export interface SellerTopSkus {
  seller_id: number;
  date_from: string;
  date_to: string;
  limit: number;
  rows: { sku: string; product_name: string; total_out: number }[];
}


// ============================================================
// PEDIDOS
// ============================================================

export const ordersApi = {
  list: (params?: Record<string, any>) =>
    api.get<Order[]>('/orders/', { params }),
  get: (id: number) =>
    api.get<Order>(`/orders/${id}`),
  import: (
    file: File,
    unit_id: number,
    opts: {
      file_type?: 'Entrada' | 'Saída';
      for_billing?: boolean;
      force_duplicates?: boolean;
      skip_duplicates?: boolean;
      generate_sep_pdf?: boolean;
      generate_exp_pdf?: boolean;
      inactive_seller_decisions?: Record<number, 'reactivate' | 'ignore'>;
      seller_link_decisions?: Record<string, SellerLinkDecision>;
      upload_id?: string;
    } = {},
  ) => {
    const form = new FormData();
    form.append('file', file);
    form.append('unit_id', unit_id.toString());
    form.append('file_type', opts.file_type || 'Saída');
    form.append('for_billing', String(opts.for_billing ?? true));
    form.append('force_duplicates', String(opts.force_duplicates ?? false));
    form.append('skip_duplicates', String(opts.skip_duplicates ?? false));
    if (opts.inactive_seller_decisions && Object.keys(opts.inactive_seller_decisions).length > 0) {
      form.append('inactive_seller_decisions', JSON.stringify(opts.inactive_seller_decisions));
    }
    if (opts.seller_link_decisions && Object.keys(opts.seller_link_decisions).length > 0) {
      form.append('seller_link_decisions', JSON.stringify(opts.seller_link_decisions));
    }
    if (opts.upload_id) {
      form.append('upload_id', opts.upload_id);
    }
    // Timeout maior que o default (30s): arquivo grande pode levar minutos.
    // Sem isso o navegador desiste antes do backend terminar de processar
    // (que continua rodando e comita normalmente, só a tela mostra erro à toa).
    return api.post<ImportResult>('/orders/import', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 600000,
    });
  },
  // Progresso do import em andamento — polling leve, sem tocar no banco
  // (ver backend/services/import_progress.py). Timeout curto de propósito:
  // se essa chamada falhar/atrasar, o frontend ignora e tenta de novo no
  // próximo tick, nunca deixa isso virar um erro pro usuário.
  importProgress: (uploadId: string) =>
    api.get<ImportProgressInfo>('/orders/import/progress', {
      params: { upload_id: uploadId },
      timeout: 8000,
    }),
  configure: (id: number, data: { file_type?: string; for_billing?: boolean }) =>
    api.patch(`/orders/${id}/config`, null, { params: data }),
  // Preencher a transportadora destrava a baixa de estoque da NF (06/08/2026)
  // — a resposta traz stock_applied e os SKUs que ficaram negativos.
  updateCarrier: (orderId: number, carrier: string) =>
    api.patch<{
      message: string;
      carrier: string | null;
      stock_applied: boolean;
      negatives: NegativeStockInfo[];
      pending: PendingStockOrderInfo | null;
    }>(`/orders/${orderId}/carrier`, { carrier }),
  // Preenche transportadora de várias NFs numa chamada só. O backend baixa o
  // estoque do lote inteiro de uma vez — não chamar updateCarrier em laço.
  batchCarrier: (updates: { order_id: number; carrier: string }[]) =>
    api.patch<BatchCarrierResult>('/orders/batch-carrier', { updates }, { timeout: 120000 }),
  // Resolve em lote os SKUs sem produto: cria o produto ou aponta o SKU da NF
  // para um produto que já existe (só nas NFs que ainda não baixaram).
  batchResolveSku: (resolutions: SkuResolutionItem[]) =>
    api.post<BatchSkuResult>('/orders/batch-resolve-sku', { resolutions }, { timeout: 120000 }),
  // NFs que ainda não baixaram estoque e o motivo — aviso fixo do Dashboard.
  pendingStock: (sessionId?: number) =>
    api.get<StockApplyReport>('/orders/pending-stock', {
      params: sessionId ? { session_id: sessionId } : undefined,
    }),
  // Reaplica NFs que já não têm mais nenhum motivo bloqueando (can_apply=true)
  // mas nunca foram reaplicadas — botão "Tentar novamente" do Dashboard
  // (19/08/2026). orderIds omitido reavalia todo o recorte pendente atual.
  retryPendingStock: (orderIds?: number[]) =>
    api.post<StockApplyReport>('/orders/pending-stock/retry', {
      order_ids: orderIds && orderIds.length ? orderIds : undefined,
    }, { timeout: 120000 }),
  downloadSessionPdf: async (sessionId: number, type: 'separation' | 'expedition'): Promise<void> => {
    const response = await api.get(`/orders/sessions/${sessionId}/pdf/${type}`, {
      responseType: 'blob',
      timeout: 60000,
    });
    const disposition: string = response.headers['content-disposition'] ?? '';
    const match = disposition.match(/filename="?([^"]+)"?/);
    const filename = match ? match[1] : `${type}_${sessionId}.pdf`;
    const url = window.URL.createObjectURL(new Blob([response.data], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  },
};


// ============================================================
// SCANNING (BIPAGEM)
// ============================================================

export interface OrderExpiryAllocation {
  expiry_date: string;   // YYYY-MM-DD
  quantity: number;
  vencido: boolean;
  lot_name?: string | null;
}

export interface OrderBoxesResponse {
  order_id: number;
  box_used: string | null;
  boxes: string[];
  order_completed: boolean;
}

export const scanningApi = {
  /** Vencimentos (FEFO) que o operador deve usar em cada SKU da NF de saída. */
  orderExpiryAllocation: (orderId: number) =>
    api.get<Record<string, OrderExpiryAllocation[]>>(`/scanning/orders/${orderId}/expiry-allocation`),
  sessions: (params?: Record<string, any>) =>
    api.get<PickingSession[]>('/scanning/sessions', { params }),
  sessionOrders: (sessionId: number, sellerId?: number, includeInactive?: boolean) =>
    api.get(`/scanning/sessions/${sessionId}/orders`, {
      params: {
        ...(sellerId ? { seller_id: sellerId } : {}),
        ...(includeInactive ? { include_inactive: true } : {}),
      },
    }),
  scan: (data: ScanRequest) =>
    api.post<ScanResponse>('/scanning/scan', data),
  interrupt: (data: {
    session_id: number;
    order_id: number;
    operator_id: number;
    /** 16/10/2026: lista de motivos (o servidor monta o texto que o seller lê). */
    reasons: { code: string; skus: string[] }[];
    other_text?: string;
  }) => api.post('/scanning/interrupt', data),
  /**
   * Conferência final de uma NF de ENTRADA (24/08/2026).
   * Sem `confirm` devolve o comparativo esperado x contado sem gravar nada;
   * com `confirm: true` lança o estoque pela contagem e conclui a NF.
   */
  finalizeEntry: (
    orderId: number,
    confirm = false,
    adjustments: EntryAdjustment[] = [],
    fromNf?: { reason?: string },
  ) =>
    api.post<EntryConference>(
      `/scanning/orders/${orderId}/finalize-entry`,
      fromNf
        ? { confirm, from_nf: true, reason: fromNf.reason ?? '' }
        : { confirm, adjustments },
    ),
  /** Pausa a conferência de entrada — a NF continua EM ABERTO para retomar depois. */
  pauseEntry: (orderId: number, reason?: string) =>
    api.post(`/scanning/orders/${orderId}/pause`, { reason }),
  /**
   * Trilha de bipagem, paginada. Todos os filtros são aplicados no SERVIDOR e se
   * combinam (AND) — inclusive a busca: com paginação, filtrar no navegador
   * acharia só dentro da página aberta e diria "nenhum resultado" para uma NF
   * que está na página seguinte.
   *
   * ⚠️ Devolve um OBJETO, não uma lista (mudou em 31/08/2026). Os totais vêm do
   * servidor porque, paginado, contar na tela devolveria o tamanho da página.
   */
  auditLog: (params?: Record<string, any>) =>
    api.get<{
      rows: Record<string, any>[];
      total: number;
      total_ok: number;
      total_errors: number;
      page: number;
      page_size: number;
      total_pages: number;
    }>('/scanning/audit-log', { params }),
  /** Transportadoras presentes nas bipagens do período (agrupadas por maiúscula/minúscula). */
  auditLogCarriers: (params?: Record<string, any>) =>
    api.get<{ value: string; label: string; total: number; variants: string[] }[]>(
      '/scanning/audit-log/carriers', { params },
    ),
  /** Mesmas linhas da trilha de bipagem, em CSV e SEM teto — é o caminho para ver
   *  um mês inteiro sem travar o navegador. Download autenticado (window.open daria 401). */
  exportAuditLogCsv: (params: Record<string, any>) => {
    const qs = new URLSearchParams(
      Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => [k, String(v)]),
    ).toString();
    return downloadAuthenticatedFile(
      `/scanning/audit-log/export/csv?${qs}`,
      `bipagens_${params.date_from ?? ''}_a_${params.date_to ?? ''}.csv`,
    );
  },
  /** Log de auditoria do sistema: todas as ações (cadastros, uploads, estoque, etc.). */
  systemAuditLog: (params?: Record<string, any>) =>
    api.get('/scanning/system-audit-log', { params }),
  productivity: (params?: Record<string, any>) =>
    api.get('/scanning/productivity', { params }),
  interruptedOrders: (params?: Record<string, any>) =>
    api.get('/scanning/interrupted-orders', { params }),
  /** Status NF a NF de um seller (por data de upload). Seller e datas obrigatórios. */
  nfStatus: (params: { seller_id: number | string; date_from: string; date_to: string }) =>
    api.get<{
      rows: Record<string, any>[];
      total: number;
      limit: number;
      truncated: boolean;
    }>('/scanning/nf-status', { params }),
  /** Mesmas linhas de nfStatus(), em CSV. Usa download autenticado (window.open daria 401). */
  exportNfStatusCsv: (params: { seller_id: number | string; date_from: string; date_to: string }) => {
    const qs = new URLSearchParams({
      seller_id: String(params.seller_id),
      date_from: params.date_from,
      date_to: params.date_to,
    }).toString();
    return downloadAuthenticatedFile(
      `/scanning/nf-status/export/csv?${qs}`,
      `status_nfs_${params.date_from}_a_${params.date_to}.csv`,
    );
  },
  updateSessionConfig: (
    sessionId: number,
    data: { file_type?: 'Entrada' | 'Saída'; for_billing?: boolean },
  ) => api.patch(`/scanning/sessions/${sessionId}/config`, data),
  /** `orderId` = NF clicada na lista (etiqueta que não lê): abre exatamente ela. */
  openByNfe: (sessionId: number, nfeKey: string, forceSellerLock?: boolean, orderId?: number) =>
    api.post(`/scanning/sessions/${sessionId}/open-by-nfe`, { nfe_key: nfeKey, force_seller_lock: !!forceSellerLock, order_id: orderId }),
  scanLogs: (sessionId: number) =>
    api.get(`/scanning/sessions/${sessionId}/scan-logs`),
  sessionCards: (params?: Record<string, any>) =>
    api.get<SessionCard[]>('/scanning/session-cards', { params }),
  /** [Admin] Finaliza sem bipagem todos os pedidos do seller na sessão */
  forceComplete: (sessionId: number, sellerId: number | null) =>
    api.post<{ success: boolean; forced: number; message: string }>(
      `/scanning/sessions/${sessionId}/force-complete`,
      { seller_id: sellerId },
    ),
  /** [Admin] Cancela o manuseio de todos os pedidos do seller na sessão */
  cancelHandling: (sessionId: number, sellerId: number | null) =>
    api.post<{ success: boolean; cancelled: number; message: string }>(
      `/scanning/sessions/${sessionId}/cancel-handling`,
      { seller_id: sellerId },
    ),
  /** [Admin/Manager] Cancela pedidos duplicados de um ou mais sellers numa sessão.
   *  confirm=false devolve um preview sem alterar nada; confirm=true executa. */
  cancelDuplicateOrders: (sessionId: number, sellerIds: number[], confirm: boolean) =>
    api.post<{
      requires_confirmation: boolean;
      preview?: { order_id: number; nf_number: string; seller_id: number; seller_name: string | null; status: string; bucket: 'pending' | 'partial_scan' | 'stock_reversal' }[];
      cancelled?: number;
      stock_reversed?: number;
      summary?: string[];
      message: string;
    }>(
      `/scanning/sessions/${sessionId}/cancel-duplicate-orders`,
      { seller_ids: sellerIds, confirm },
    ),
  /** [Admin] Inativa uma NF individual. Motivo obrigatório — vai para o log de auditoria. */
  deactivateOrder: (orderId: number, reason: string) =>
    api.post<{ success: boolean; message: string; stock_reversed: boolean }>(
      `/scanning/orders/${orderId}/deactivate`,
      { reason },
    ),
  /** [Admin] Reativa uma NF inativada — sempre volta como pendente. */
  reactivateOrder: (orderId: number) =>
    api.post<{ success: boolean; message: string }>(
      `/scanning/orders/${orderId}/reactivate`,
      {},
    ),
  suggestedBox: (orderId: number) =>
    api.get<{ order_id: number; seller_default: string | null; suggested: string | null; box_used: string | null; boxes?: string[]; effective: string | null; own_boxes?: SellerOwnBox[] }>(
      `/scanning/orders/${orderId}/suggested-box`
    ),
  saveOrderBox: (orderId: number, boxUsed: string | null) =>
    api.patch<{ order_id: number; box_used: string | null; boxes?: string[]; order_completed: boolean }>(
      `/scanning/orders/${orderId}/box`,
      { box_used: boxUsed }
    ),
  // Várias caixas por NF (02/12/2026): clicar acrescenta; a mesma pode repetir.
  addOrderBox: (orderId: number, box: string) =>
    api.post<OrderBoxesResponse>(`/scanning/orders/${orderId}/boxes`, { box }),
  removeOrderBox: (orderId: number, index: number, box: string) =>
    api.delete<OrderBoxesResponse>(`/scanning/orders/${orderId}/boxes/${index}`, { params: { box } }),
  clearOrderBoxes: (orderId: number) =>
    api.delete<OrderBoxesResponse>(`/scanning/orders/${orderId}/boxes`),
};


// ============================================================
// ESTOQUE
// ============================================================

export const inventoryApi = {
  /** `periods`: 'AAAA-MM-DD:AAAA-MM-DD,...' — entradas, saídas e saldo só desse período. */
  stock: (sellerId: number, periods?: string) =>
    api.get<StockPosition[]>(`/inventory/stock/${sellerId}`, { params: { periods } }),
  movements: (sellerId: number, dateFrom?: string, dateTo?: string) =>
    api.get(`/inventory/movements/${sellerId}`, { params: { date_from: dateFrom, date_to: dateTo } }),
  manualMovement: (data: Record<string, any>) =>
    api.post('/inventory/movements/manual', data),
  /** Importação em lote — muito mais rápido que manualMovement() em loop */
  bulkMovements: (data: { seller_id: number; rows: Record<string, any>[] }) =>
    api.post<{ imported: number; errors: string[] }>('/inventory/movements/bulk', data),
  skuHistory: (sellerId: number, sku: string, days = 90) =>
    api.get(`/inventory/sku-history/${sellerId}/${encodeURIComponent(sku)}`, { params: { days } }),
  exportStockCsv: (sellerId: number) =>
    downloadAuthenticatedFile(
      `/inventory/stock/${sellerId}/export/csv`,
      `estoque_${sellerId}.csv`,
    ),
  /** `view`: período e SKUs da tela, na ordem dela. Sem ele, sai o estoque completo. */
  exportStockXlsx: (sellerId: number, view?: { periods?: string; skus: string[] }) =>
    downloadAuthenticatedFile(
      `/inventory/stock/${sellerId}/export/xlsx`,
      `estoque_${sellerId}.xlsx`,
      view,
    ),
  exportMovementsCsv: (sellerId: number, dateFrom?: string, dateTo?: string) => {
    const params = new URLSearchParams();
    if (dateFrom) params.set('date_from', dateFrom);
    if (dateTo) params.set('date_to', dateTo);
    const qs = params.toString();
    return downloadAuthenticatedFile(
      `/inventory/movements/${sellerId}/export/csv${qs ? `?${qs}` : ''}`,
      `movimentacoes_${sellerId}.csv`,
    );
  },
  skuLookup: (sellerId: number, sku: string) =>
    api.get<{ found: boolean; sku: string; name?: string; barcode_seller?: string }>('/inventory/sku-lookup', { params: { seller_id: sellerId, sku } }),
  updateMovement: (movementId: number, data: Record<string, any>) =>
    api.put(`/inventory/movements/${movementId}`, data),
  /** Apaga DEFINITIVAMENTE a linha de movimentação (admin + senha). */
  deleteMovement: (movementId: number, passphrase: string) =>
    api.delete(`/inventory/movements/${movementId}`, { data: { passphrase } }),
  /** Verifica a senha de edição imediatamente no backend (sem abrir o formulário). */
  verifyPassphrase: (passphrase: string) =>
    api.post<{ valid: boolean }>('/inventory/verify-passphrase', { passphrase }),
  analyzeHistory: (sellerId: number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.post<{
      total_rows: number;
      total_skus: number;
      already_registered: number;
      unknown_skus: { sku: string; suggested_name: string; count: number }[];
    }>(`/inventory/import-history/${sellerId}/analyze`, form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000, // 2 min — arquivo grande
    });
  },
  /** force=true ignora a trava de SKU não cadastrado ("Cadastrar mesmo assim"). */
  executeHistory: (sellerId: number, file: File, productNames: Record<string, string>, force = false) => {
    const form = new FormData();
    form.append('file', file);
    form.append('product_names', JSON.stringify(productNames));
    form.append('force', String(force));
    return api.post<{
      imported: number;
      products_created: number;
      skipped: number;
      errors: string[];
    }>(`/inventory/import-history/${sellerId}/execute`, form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000, // 3 min — pode ter muitas movimentações
    });
  },
  /** Bulk upload de posição de estoque multi-seller (admin) — otimizado para 1M+ linhas */
  bulkStockUpload: (
    formData: FormData,
    onUploadProgress?: (e: AxiosProgressEvent) => void,
  ) =>
    api.post<{
      ok: boolean;
      total_rows: number;
      valid_rows: number;
      created: number;
      errors: string[];
      duration_sec: number;
    }>('/inventory/bulk-stock-upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000, // 5 min para 1M+ linhas
      onUploadProgress,
    }),
  /** Valor Un por Excel (07/10/2026, Portal do Seller) — modelo com 1 linha por SKU ativo. */
  downloadValuesTemplate: () =>
    downloadAuthenticatedFile('/inventory/valores/modelo', 'MODELO_VALORES_ESTOQUE.xlsx'),
  /** Confere a planilha de valores sem gravar nada. */
  analyzeValues: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post<ValuesAnalyzeResult>('/inventory/valores/analyze', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000,
    });
  },
  /** Grava. Tudo-ou-nada: 422 com a lista de erros. O servidor revalida do zero. */
  submitValues: (rows: ValuesRow[]) =>
    api.post<{ total: number; changed: number; warnings: number }>('/inventory/valores/lancar', { rows }),
  /** Edição individual. value=null APAGA o valor (volta a "sem valor"). */
  setSkuValue: (sku: string, value: number | string | null) =>
    api.put<{ sku: string; seller_unit_value: number | null }>('/inventory/valores/sku', { sku, value }),
  /** Lançar por Excel (23/09/2026) — baixa o modelo. Precisa do Bearer token (window.open daria 401). */
  downloadSheetTemplate: () =>
    downloadAuthenticatedFile('/inventory/planilha/modelo', 'MODELO_LANCAMENTO_ESTOQUE.xlsx'),
  /** Lançar por Excel — confere a planilha do seller sem gravar nada. */
  analyzeSheet: (sellerId: number, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post<SheetAnalyzeResult>(`/inventory/planilha/${sellerId}/analyze`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000,
    });
  },
  /** Lançar por Excel — grava. Tudo-ou-nada: 422 com a lista de erros quando alguma linha trava. */
  submitSheet: (sellerId: number, rows: SheetMovementRow[]) =>
    api.post<{ total: number; entradas: number; saidas: number; warnings: number }>(
      `/inventory/planilha/${sellerId}/lancar`,
      { rows },
    ),
};

// Valor Un por Excel (07/10/2026) — ver backend/routers/stock_values.py
export interface ValuesRow {
  line: number;
  sku: string;
  product_name: string | null;
  current_value: number | null;
  /** Valor novo; null = célula vazia (mantém o atual). */
  value: number | null;
  errors: string[];
  warnings: string[];
}
export interface ValuesAnalyzeResult {
  seller_id: number;
  total: number;
  rows: ValuesRow[];
  errors: string[];
  warnings: string[];
  changes: { sku: string; product_name: string | null; before: number | null; after: number }[];
  can_submit: boolean;
}

// Lançar por Excel (23/09/2026) — ver backend/routers/stock_excel.py
export interface SheetMovementRow {
  line: number;
  movement_date: string | null;
  movement_type: string;
  sku: string;
  product_name: string | null;
  quantity: number | string | null;
  nf_number: string;
  observation: string;
  errors: string[];
  warnings: string[];
}

export interface SheetSkuSummary {
  sku: string;
  product_name: string | null;
  stock_before: number;
  total_in: number;
  total_out: number;
  stock_after: number;
  goes_negative: boolean;
}

export interface SheetAnalyzeResult {
  seller_id: number;
  seller_name: string;
  total: number;
  entradas: number;
  saidas: number;
  rows: SheetMovementRow[];
  errors: string[];
  warnings: string[];
  skus: SheetSkuSummary[];
  can_submit: boolean;
}


// ============================================================
// CADASTROS
// ============================================================

export const cadastrosApi = {
  // Padrão = só ativos. Seller inativo só aparece na tela de cadastro (/sellers)
  // e no Faturamento, que passam activeOnly=false explicitamente. Ver CLAUDE.md.
  sellers: (activeOnly = true) => api.get('/cadastros/sellers', { params: { active_only: activeOnly } }),
  createSeller: (data: Record<string, any>) => api.post('/cadastros/sellers', data),
  updateSeller: (id: number, data: Record<string, any>) => api.put(`/cadastros/sellers/${id}`, data),
  /**
   * Inativa um seller. Sem `confirm`, o backend só devolve um aviso
   * (`requires_confirmation` + `open_orders`) quando o seller ainda tem pedido
   * em aberto — nada é alterado. Reenviar com `confirm=true` para inativar.
   */
  deleteSeller: (id: number, confirm = false) =>
    api.delete<{
      message?: string;
      requires_confirmation?: boolean;
      seller_name?: string;
      open_orders?: number;
    }>(`/cadastros/sellers/${id}`, { params: { confirm } }),
  units: (includeInactive = false) => api.get('/cadastros/units', { params: { include_inactive: includeInactive } }),
  createUnit: (data: Record<string, any>) => api.post('/cadastros/units', data),
  updateUnit: (id: number, data: Record<string, any>) => api.put(`/cadastros/units/${id}`, data),
  deleteUnit: (id: number) => api.delete(`/cadastros/units/${id}`),
  assignSellersToUnit: (unitId: number, sellerIds: number[]) =>
    api.patch(`/cadastros/units/${unitId}/sellers`, { seller_ids: sellerIds }),
  sellersWithoutUnit: () =>
    api.get<{ id: number; trade_name: string; order_count: number }[]>('/cadastros/sellers/without-unit'),
  mergeSellerOrders: (fromSellerId: number, toSellerId: number) =>
    api.post<{ migrated_orders: number; from_seller_id: number; to_seller_id: number }>(
      `/cadastros/sellers/${fromSellerId}/merge-orders-into/${toSellerId}`,
    ),
  assignSellerUnit: (sellerId: number, unitId: number) =>
    api.post<{ seller_id: number; unit_id: number }>(
      `/cadastros/sellers/${sellerId}/assign-unit`,
      { unit_id: unitId },
    ),
  sellerStats: (sellerId: number) =>
    api.get<{ seller_id: number; total_skus: number; skus_with_stock: number; skus_zero_stock: number; total_stock_value: number }>(
      `/cadastros/sellers/${sellerId}/stats`
    ),
  products: (params?: {
    seller_id?: number;
    search?: string;
    active_only?: boolean;
    page?: number;
    page_size?: number;
  }) => api.get<{
    items: Product[];
    total: number;
    page: number;
    page_size: number;
    pages: number;
  }>('/cadastros/products', { params }),
  createProduct: (data: {
    seller_id: number; sku: string; name: string;
    barcode_seller?: string; box_type?: string; unit_value?: number; is_input?: boolean;
  }) => api.post('/cadastros/products', data),
  updateProduct: (id: number, data: {
    name?: string; barcode_seller?: string; box_type?: string;
    unit_value?: number; is_input?: boolean; active?: boolean;
  }) => api.put(`/cadastros/products/${id}`, data),
  deleteProduct: (id: number) => api.delete(`/cadastros/products/${id}`),
  reactivateProduct: (id: number) => api.post(`/cadastros/products/${id}/reactivate`),
  bulkPasteProducts: (items: any[]) => api.post('/cadastros/products/bulk-paste', items),
  bulkUploadProducts: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post('/cadastros/products/bulk-upload', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 300000, // 5 min — planilhas grandes (20k+ linhas)
    });
  },
  downloadBulkUploadTemplate: () =>
    downloadAuthenticatedFile('/cadastros/products/bulk-upload/template', 'modelo_upload_produtos.xlsx'),
  kits: (sellerId?: number) => api.get('/cadastros/kits', { params: { seller_id: sellerId } }),
  kitExpansionLog: (sellerId?: number, kitSku?: string) =>
    api.get('/cadastros/kits/expansion-log', { params: { seller_id: sellerId, kit_sku: kitSku } }),
  createKit: (data: Record<string, any>) => api.post('/cadastros/kits', data),
  updateKit: (id: number, data: any) => api.put(`/cadastros/kits/${id}`, data),
  deleteKit: (id: number) => api.delete(`/cadastros/kits/${id}`),
  bulkImportKits: (payload: { items: any[] }) => api.post('/cadastros/kits/bulk-import', payload),
  // Componentes de kit sem vínculo com o cadastro de produtos (tela /kits/vincular)
  kitUnlinkedComponents: (sellerId?: number) =>
    api.get('/cadastros/kits/unlinked-components', { params: { seller_id: sellerId } }),
  linkKitComponent: (itemId: number, productId: number) =>
    api.post(`/cadastros/kits/items/${itemId}/link`, { product_id: productId }),
  // Import da planilha de kits (aba CADASTRO KITS) — 2 passos, igual ao histórico de estoque
  analyzeKitFile: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post('/cadastros/kits/import-file/analyze', fd, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000,
    });
  },
  // sellerDecisions: seller_id para vincular, 'skip' para não importar o cliente,
  // ou 'reactivate' para religar um seller desativado e importar nele
  executeKitFile: (
    file: File,
    sellerDecisions?: Record<string, number | 'skip' | 'reactivate'>,
  ) => {
    const fd = new FormData();
    fd.append('file', file);
    if (sellerDecisions) fd.append('seller_decisions', JSON.stringify(sellerDecisions));
    return api.post('/cadastros/kits/import-file/execute', fd, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000,
    });
  },
  boxRules: (sellerId: number) => api.get(`/cadastros/box-algorithm/${sellerId}`),
  createBoxRule: (data: Record<string, any>) => api.post('/cadastros/box-algorithm', data),
  deleteBoxRule: (id: number) => api.delete(`/cadastros/box-algorithm/${id}`),
  calculateBox: (sellerId: number, numProducts: number, score: number) =>
    api.get(`/cadastros/box-algorithm/${sellerId}/calculate`, {
      params: { num_products: numProducts, score },
    }),
  users: (params?: Record<string, any>) => api.get('/cadastros/users', { params }),
  createUser: (data: Record<string, any>) => api.post('/cadastros/users', data),
  updateUser: (id: number, data: Record<string, any>) => api.put(`/cadastros/users/${id}`, data),
  deleteUser:     (id: number) => api.delete(`/cadastros/users/${id}`),
  reactivateUser: (id: number) => api.post(`/cadastros/users/${id}/reactivate`),
  setTempPassword: (id: number) =>
    api.put(`/cadastros/users/${id}`, { password: '123456', force_password_change: true }),
  /** Caixa padrão do seller no Scanner (null = sem padrão). manager+ */
  setSellerDefaultBox: (sellerId: number, defaultBox: string | null) =>
    api.put(`/cadastros/sellers/${sellerId}/default-box`, { default_box: defaultBox }),
  /** Caixas próprias do seller: ligar/desligar e renomear. manager+ */
  sellerOwnBoxes: (sellerId: number) =>
    api.get<{ boxes: SellerOwnBox[] }>(`/cadastros/sellers/${sellerId}/own-boxes`),
  saveSellerOwnBoxes: (sellerId: number, boxes: SellerOwnBox[]) =>
    api.put<{ boxes: SellerOwnBox[] }>(`/cadastros/sellers/${sellerId}/own-boxes`, { boxes }),
  uploadExperienceFile: (sellerId: number, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post(`/cadastros/sellers/${sellerId}/experience-file`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  discontinuedSkus: (sellerId: number) =>
    api.get(`/cadastros/sellers/${sellerId}/discontinued-skus`),
  analyzeDiscontinuedSkus: (sellerId: number, skus: string[]) =>
    api.post(`/cadastros/sellers/${sellerId}/discontinued-skus/analyze`, { skus }),
  confirmDiscontinuedSkus: (sellerId: number, skus: string[]) =>
    api.post(`/cadastros/sellers/${sellerId}/discontinued-skus/confirm`, { skus }),
  removeDiscontinuedSku: (sellerId: number, sku: string) =>
    api.delete(`/cadastros/sellers/${sellerId}/discontinued-skus/${encodeURIComponent(sku)}`),
  previewReactivateSkus: (sellerId: number, skus: string[]) =>
    api.post(`/cadastros/sellers/${sellerId}/discontinued-skus/reactivate-preview`, { skus }),
  confirmReactivateSkus: (sellerId: number, skus: string[]) =>
    api.post(`/cadastros/sellers/${sellerId}/discontinued-skus/reactivate-confirm`, { skus }),
};

export interface DiscontinuedSkuRow {
  sku: string;
  discontinued_at: string;
  created_by_name: string | null;
}

export interface DiscontinuedSkuPreviewRow {
  sku: string;
  found: boolean;
  current_stock: number | null;
  already_discontinued: boolean;
}

export interface ReactivateSkuPreviewRow {
  sku: string;
  found: boolean;
  discontinued_at: string | null;
}

// ============================================================
// FATURAMENTO
// ============================================================

export interface BillingSellerParams {
  seller_id?: number;
  preco_unitario: number;
  min_pedidos: number;
  // Mínimo do plano (01/10/2026): até min_pedidos NFs B2C cobra este valor (+ adicionais). 0 = sem.
  valor_minimo_b2c?: number;
  // Recebimentos de carga (23/10/2026): cobra valor_recebimento por recebimento acima da franquia. 0 e 0 = sem.
  franquia_recebimentos?: number;
  valor_recebimento?: number;
  // SKUs com saldo (30/11/2026): cobra valor_sku_adicional por SKU acima da franquia. 0 e 0 = sem.
  franquia_skus?: number;
  valor_sku_adicional?: number;
  manuseio_b2b: number;
  valor_caixa_b2b: number;
  adic_produto_b2b: number;
  franquia_produtos_b2b: number;
  limite_itens_b2b: number;
  tipos_caixa_inclusos: string;
  cota_caixas_mes: number;
  franquia_m3: number;
  preco_m3: number;
  seguro_incluso: boolean;
  aliquota_seguro: number;
  armazenagem_inclusa: boolean;
  // Cobrança por faixa de pedidos B2C (09/09/2026). faixas_pedidos = JSON:
  // [{"de":100,"ate":200,"preco":30}, ...] (contíguas).
  usar_faixas_pedidos?: boolean;
  faixas_pedidos?: string;
  // Metadado (09/09/2026): mês de início do contrato ('YYYY-MM' ou vazio).
  // Só alimenta o aviso de reajuste — não entra no cálculo.
  inicio_contrato?: string;
}

export const EMPTY_BILLING_PARAMS: BillingSellerParams = {
  preco_unitario: 0, min_pedidos: 0, valor_minimo_b2c: 0, franquia_recebimentos: 0, valor_recebimento: 0,
  franquia_skus: 0, valor_sku_adicional: 0,
  manuseio_b2b: 0, valor_caixa_b2b: 0,
  adic_produto_b2b: 0, franquia_produtos_b2b: 15,
  limite_itens_b2b: 0, tipos_caixa_inclusos: '', cota_caixas_mes: 0,
  franquia_m3: 0, preco_m3: 0, seguro_incluso: false, aliquota_seguro: 0.30,
  armazenagem_inclusa: false,
  usar_faixas_pedidos: false, faixas_pedidos: '', inicio_contrato: '',
};

export interface BillingReceiptItem {
  id: number; received_at: string | null; scheduled_date: string | null; period: string; nfs: string[];
}
export interface BillingReceiptsRow {
  seller_id: number; seller_name: string; unit_id: number | null; unit_name: string | null;
  active: boolean; status: 'open' | 'closed';
  qtd: number; franquia: number; valor_unit: number; adicional: number;
  items: BillingReceiptItem[];
}
export interface BillingReceiptsMonth {
  ref_month: string; rows: BillingReceiptsRow[]; total_qtd: number; total_adicional: number;
}

export interface BillingSkusRow {
  seller_id: number; seller_name: string; unit_id: number | null; unit_name: string | null;
  active: boolean; status: 'open' | 'closed';
  // qtd nulo = mês fechado sem a cobrança por SKU
  qtd: number | null; franquia: number; valor_unit: number; adicional: number;
}
export interface BillingSkusMonth {
  ref_month: string; aplica: boolean; inicio: string;
  rows: BillingSkusRow[]; total_qtd: number; total_adicional: number;
}

export interface BillingBoxPrice { box_key: string; price: number | null }

// Lista canônica de caixas — repetida no Scanner, faturamento e cadastro do seller.
// 13/09/2026: "Própria" virou 4 caixas próprias por tamanho.
export const CANONICAL_BOXES = [
  '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11',
  'Saco de Embarque',
  'Própria PP', 'Própria P', 'Própria M', 'Própria G', 'Própria GG', 'Próprio Saco de Embarque',
  'B2B 1', 'B2B 2',
] as const;

// Caixas que o próprio seller envia — usadas pra estilizar o botão no Scanner
// (cor diferente) e como âncora dos insumos travados na aba Insumos do Portal.
export const PROPRIO_BOXES = [
  'Própria PP', 'Própria P', 'Própria M', 'Própria G', 'Própria GG', 'Próprio Saco de Embarque',
  'B2B 1', 'B2B 2',
] as const;

/** Caixa própria configurada por seller (14/12/2026). `label` é só exibição:
 *  o que se grava na NF é sempre a `box_key`. null = nome padrão. */
export interface SellerOwnBox { box_key: string; enabled: boolean; label: string | null }

export interface BillingSellerBoxPrices {
  prices: BillingBoxPrice[];      // uma entrada por caixa canônica; price null = usa o global
}

export const billingApi = {
  // parâmetros default do seller (aba Comercial + topo do Faturamento)
  sellerParams: (sellerId: number) =>
    api.get<BillingSellerParams>(`/billing/seller-params/${sellerId}`),
  saveSellerParams: (sellerId: number, body: BillingSellerParams) =>
    api.put(`/billing/seller-params/${sellerId}`, body),

  // tabela global de adicional por caixa
  boxPrices: () => api.get<{ prices: BillingBoxPrice[] }>('/billing/box-prices'),
  saveBoxPrices: (prices: BillingBoxPrice[]) =>
    api.put('/billing/box-prices', { prices }),

  // preço de caixa + grupo A por seller (aba "Caixas" do cadastro de seller)
  sellerBoxPrices: (sellerId: number) =>
    api.get<BillingSellerBoxPrices>(`/billing/seller-box-prices/${sellerId}`),
  saveSellerBoxPrices: (sellerId: number, body: BillingSellerBoxPrices) =>
    api.put(`/billing/seller-box-prices/${sellerId}`, body),

  // fechamento mensal
  closing: (sellerId: number, refMonth: string) =>
    api.get(`/billing/closing/${sellerId}/${refMonth}`),
  saveClosing: (sellerId: number, refMonth: string, body: any) =>
    api.put(`/billing/closing/${sellerId}/${refMonth}`, body),
  closeMonth: (sellerId: number, refMonth: string) =>
    api.post(`/billing/closing/${sellerId}/${refMonth}/close`),
  reopenMonth: (sellerId: number, refMonth: string) =>
    api.post(`/billing/closing/${sellerId}/${refMonth}/reopen`),
  downloadClosingPdf: (sellerId: number, refMonth: string) =>
    downloadAuthenticatedFile(`/billing/closing/${sellerId}/${refMonth}/pdf`,
      `fatura_${refMonth}.pdf`),
  downloadClosingExcel: (sellerId: number, refMonth: string) =>
    downloadAuthenticatedFile(`/billing/closing/${sellerId}/${refMonth}/excel`,
      `fatura_${refMonth}.xlsx`),

  // fatura do próprio seller (Portal do Seller, aba "Financeiro")
  // Escopo pelo token: não há seller_id na URL.
  myClosing: (refMonth: string) =>
    api.get(`/billing/my/${refMonth}`),
  downloadMyClosingPdf: (refMonth: string) =>
    downloadAuthenticatedFile(`/billing/my/${refMonth}/pdf`,
      `fatura_${refMonth}.pdf`),
  downloadMyClosingExcel: (refMonth: string) =>
    downloadAuthenticatedFile(`/billing/my/${refMonth}/excel`,
      `fatura_${refMonth}.xlsx`),

  // consolidado do mês
  consolidated: (refMonth: string) =>
    api.get(`/billing/consolidated/${refMonth}`),
  // aba "Recebimentos" (23/10/2026): recebimentos de carga do mês, por seller
  receipts: (refMonth: string) =>
    api.get<BillingReceiptsMonth>(`/billing/receipts/${refMonth}`),
  // aba "SKUs" (30/11/2026): SKUs com saldo e adicional do mês, por seller
  skus: (refMonth: string) =>
    api.get<BillingSkusMonth>(`/billing/skus/${refMonth}`),
  // anotação manual do financeiro: seller pagou a fatura do mês? (01/10/2026)
  setPaid: (refMonth: string, sellerId: number, paid: boolean) =>
    api.put<{ paid: boolean; paid_at: string | null; paid_by: string | null }>(
      `/billing/consolidated/${refMonth}/paid/${sellerId}`, { paid }),
  downloadConsolidatedExcel: (refMonth: string) =>
    downloadAuthenticatedFile(`/billing/consolidated/${refMonth}/excel`,
      `consolidado_${refMonth}.xlsx`),
  downloadConsolidatedZip: (refMonth: string) =>
    downloadAuthenticatedFile(`/billing/consolidated/${refMonth}/pdfs.zip`,
      `faturas_${refMonth}.zip`),

  // acesso protegido ao Financeiro (02/09/2026) — código de 6 dígitos por e-mail,
  // libera 4h por usuário. Ver Billing.tsx (tela-portão).
  accessStatus: () => api.get<BillingAccessStatus>('/billing/access/status'),
  requestAccessCode: () =>
    api.post<{ enviado: boolean; expira_em_seg: number }>('/billing/access/request'),
  verifyAccessCode: (codigo: string) =>
    api.post<{ liberado_ate: string }>('/billing/access/verify', { codigo }),
};

export interface BillingAccessStatus {
  ativo: boolean;
  liberado_ate: string | null;
  bloqueado_ate: string | null;
}


// ============================================================
// CONFIGURAÇÕES GERAIS
// ============================================================

export const settingsApi = {
  getAll: () =>
    api.get<Record<string, { value: string; description: string; updated_at: string | null }>>('/settings'),
  update: (data: Record<string, string>) =>
    api.put('/settings', data),
  watcherStatus: () =>
    api.get<{
      running: boolean;
      last_run: string | null;
      next_run: string | null;
      last_check: string | null;
      interval_sec: number;
      files_processed: number;
      error: string | null;
      last_files: Array<{ name: string; dest: string; reason: string; details: string }>;
    }>('/settings/watcher/status'),
  startWatcher: () =>
    api.post('/settings/watcher/start'),
  stopWatcher: () =>
    api.post('/settings/watcher/stop'),
};


// ============================================================
// IMPORTAÇÃO / SESSIONS
// ============================================================

export const importApi = {
  upload: (file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post<{ session_id: number; message: string }>('/orders/import', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
  },
  sessions: (params?: { skip?: number; limit?: number; seller_id?: number }) =>
    api.get<{ items: any[]; total: number }>('/orders/sessions', { params }),
  sessionDetail: (sessionId: number) =>
    api.get<any>(`/orders/sessions/${sessionId}`),
  deleteSession: (sessionId: number) =>
    api.delete(`/orders/sessions/${sessionId}`),
};


// ============================================================
// RELATÓRIO DE ESTOQUE
// ============================================================

export const stockApi = {
  report: (params?: { seller_id?: number; search?: string; low_stock?: boolean }) =>
    api.get<any[]>('/stock/report', { params }),
  exportReport: (sellerId?: number) => {
    const params = sellerId ? `?seller_id=${sellerId}` : '';
    window.open(`${API_BASE}/stock/report/export${params}`, '_blank');
  },
  history: (skuId: number) =>
    api.get<any[]>(`/stock/history/${skuId}`),
};


// ============================================================
// PORTAL DO SELLER
// ============================================================

export const portalApi = {
  orders: (params?: { date?: string; status?: string; search?: string }) =>
    api.get<any[]>('/portal/orders', { params }),
  stockReport: (params?: { search?: string }) =>
    api.get<any[]>('/portal/stock', { params }),
  movements: (params?: { date_from?: string; date_to?: string; search?: string }) =>
    api.get<any[]>('/portal/movements', { params }),
};


// ============================================================
// DEVOLUÇÕES
// ============================================================

/** Uma linha de devolução, no formato que o backend valida e grava. */
export interface ReturnRow {
  line?: number;
  seller_id?: number | null;
  seller_name?: string;
  nf_number: string;
  sku: string;
  product_name?: string | null;
  quantity: number | null;
  returns_stock: boolean | null;
  reason?: string;
}

export interface ReturnAnalyzeResult {
  total: number;
  rows: ReturnRow[];
  errors: string[];
  can_submit: boolean;
  returning: number;
  not_returning: number;
}

export const returnsApi = {
  /** Baixa o Excel modelo. Precisa do Bearer token — window.open daria 401. */
  downloadTemplate: () =>
    downloadAuthenticatedFile('/devolucoes/modelo', 'MODELO_DEVOLUCOES.xlsx'),
  /** Confere a planilha sem gravar nada. */
  analyze: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return api.post<ReturnAnalyzeResult>('/devolucoes/analyze', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000,
    });
  },
  /** Grava. Tudo-ou-nada: 422 com a lista de erros quando alguma linha trava. */
  submit: (rows: ReturnRow[]) =>
    api.post<{ total: number; returned_to_stock: number; not_returned: number }>(
      '/devolucoes/lancar',
      { rows },
    ),
};


// ============================================================
// INSUMOS DO CLIENTE (13/09/2026)
// ============================================================
// Insumo = material sem código de barras (adesivo, cartão, caixa própria...)
// que o seller manda pra Kiwkiw. Saldo ESTIMADO por regra, gerenciado pelo
// próprio seller no Portal — nunca toca em estoque de produto nem faturamento.

// 23/09/2026: BOX_OCCURRENCE (qualquer caixa canônica) e SUPPLY_OCCURRENCE
// (por consumo de outro insumo, com encadeamento) liberadas pro próprio seller.
export type SupplyRuleType = 'PER_ORDER' | 'SKU_OCCURRENCE' | 'SKU_QUANTITY' | 'BOX_OCCURRENCE' | 'SUPPLY_OCCURRENCE';

export interface ClientSupplyRule {
  id: number;
  rule_type: SupplyRuleType;
  sku: string | null;
  box_key: string | null;
  source_supply_id: number | null;
  source_supply_name: string | null;
  box_label?: string | null;      // nome da caixa para este seller
  quantity: number;
}

export interface ClientSupplyEntry {
  id: number;
  quantity: number;
  entry_date: string;
  note: string;
  is_balance: boolean;
}

export interface ClientSupply {
  id: number;
  seller_id: number;
  name: string;
  count_from_date: string;
  locked: boolean;
  box_key: string | null;
  box_disabled?: boolean;         // caixa própria desligada: números vêm zerados
  entries: ClientSupplyEntry[];
  rules: ClientSupplyRule[];
  total_entradas: number;
  consumo_estimado: number;
  saldo_estimado: number;
  entradas_periodo: number;
  consumo_periodo: number;
}

export interface ClientSupplyMovement {
  movement_date: string | null;
  type: 'entrada' | 'balanco' | 'consumo';
  supply_id: number;
  supply_name: string;
  quantity: number;
  note: string | null;
  nf_number: string | null;
  rule_desc: string | null;
}

// ── Controle de Vencimentos (03/11/2026) ─────────────────────────────────────
export interface ExpiryLine {
  id: number;
  seller_id: number;
  sku: string;
  product_name: string | null;
  expiry_date: string;         // ISO yyyy-mm-dd
  lot_name: string | null;     // opcional — null = "Sem lote"
  qty_inicial: number;
  qty_atual: number;
  qty_reservada: number;
  qty_disponivel: number;
  state: 'a_chegar' | 'ativo';
  origin_type: 'portal' | 'inbound' | 'estorno';
  origin_nf_number: string | null;
  situation: 'vencido' | 'aviso' | 'ok';
  days_remaining: number;
  aviso_dias: number;
  created_at: string;
}

export interface ExpiryAlertConfig {
  default_days: number;
  overrides: { sku: string; days: number }[];
}

export interface ExpiryDisposal {
  id: number;
  seller_id: number;
  expiry_line_id: number;
  sku: string;
  type: 'descarte' | 'retirada';
  qty: number;
  obs: string | null;
  status: 'solicitado' | 'atendido' | 'cancelado';
  requested_at: string;
  fulfilled_at: string | null;
  cancelled_at: string | null;
  product_name: string | null;
  expiry_date: string | null;
  lot_name?: string | null;
}

export interface ExpiryNotice {
  id: number;
  type: 'vencido_enviado' | 'disposal';
  seller_id: number;
  seller_name: string | null;
  sku: string | null;
  product_name: string | null;
  expiry_date: string | null;
  order_id: number | null;
  nf_number: string | null;
  disposal_id: number | null;
  disposal_type: string | null;
  disposal_qty: number | null;
  lot_name?: string | null;
  payload: string | null;
  created_at: string;
}

export interface ExpiryLoginModal {
  show: boolean;
  counts: { vencidos?: number; aviso?: number };
  top: ExpiryLine[];
}

export const expiryApi = {
  listLines: (params?: {
    seller_id?: number;
    sku?: string;
    include_a_chegar?: boolean;
    situation_filter?: 'vencido' | 'aviso' | 'ok';
    search?: string;
  }) =>
    api.get<ExpiryLine[]>('/vencimentos/lines', { params }),

  // `sellerId` só para admin/gerente (17/12/2026); o seller não manda — vale o do token.
  createLine: (data: { sku: string; expiry_date_text: string; quantity: number; lot_name?: string }, sellerId?: number) =>
    api.post<ExpiryLine>('/vencimentos/lines', data, { params: sellerId ? { seller_id: sellerId } : undefined }),

  updateLine: (id: number, data: { expiry_date_text?: string; quantity?: number; lot_name?: string }, sellerId?: number) =>
    api.put<ExpiryLine>(`/vencimentos/lines/${id}`, data, { params: sellerId ? { seller_id: sellerId } : undefined }),

  deleteLine: (id: number, sellerId?: number) =>
    api.delete(`/vencimentos/lines/${id}`, { params: sellerId ? { seller_id: sellerId } : undefined }),

  alertConfig: (sellerId?: number) =>
    api.get<ExpiryAlertConfig>('/vencimentos/alert-config', {
      params: sellerId ? { seller_id: sellerId } : undefined,
    }),

  putAlertConfig: (defaultDays: number, sellerId?: number) =>
    api.put<ExpiryAlertConfig>('/vencimentos/alert-config', { default_days: defaultDays },
      { params: sellerId ? { seller_id: sellerId } : undefined }),

  putAlertOverride: (sku: string, days: number | null, sellerId?: number) =>
    api.put<ExpiryAlertConfig>('/vencimentos/alert-config/sku', { sku, days },
      { params: sellerId ? { seller_id: sellerId } : undefined }),

  listDisposals: (params?: { seller_id?: number; status_filter?: string }) =>
    api.get<ExpiryDisposal[]>('/vencimentos/disposals', { params }),

  createDisposal: (data: {
    expiry_line_id: number;
    type: 'descarte' | 'retirada';
    qty: number;
    obs?: string;
  }, sellerId?: number) =>
    api.post<ExpiryDisposal>('/vencimentos/disposals', data, { params: sellerId ? { seller_id: sellerId } : undefined }),

  cancelDisposal: (id: number, sellerId?: number) =>
    api.delete(`/vencimentos/disposals/${id}`, { params: sellerId ? { seller_id: sellerId } : undefined }),

  fulfillDisposal: (id: number, launchStock = false) =>
    api.post<ExpiryDisposal>(`/vencimentos/disposals/${id}/fulfill`, null, {
      params: launchStock ? { launch_stock: true } : undefined,
    }),

  listNotices: () => api.get<ExpiryNotice[]>('/vencimentos/notices'),
  noticeCount: () => api.get<{ total: number }>('/vencimentos/notices/count'),
  dismissNotice: (id: number) => api.post(`/vencimentos/notices/${id}/dismiss`),
  resolveNotice: (id: number) => api.post(`/vencimentos/notices/${id}/resolve`),

  loginModal: () => api.get<ExpiryLoginModal>('/vencimentos/login-modal'),
  dismissLoginModal: () => api.post('/vencimentos/login-modal/dismiss'),

  exportXlsx: (params?: {
    seller_id?: number;
    sku?: string;
    situation_filter?: string;
    include_a_chegar?: boolean;
    search?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.seller_id) qs.set('seller_id', String(params.seller_id));
    if (params?.sku) qs.set('sku', params.sku);
    if (params?.situation_filter) qs.set('situation_filter', params.situation_filter);
    if (params?.include_a_chegar !== undefined) qs.set('include_a_chegar', String(params.include_a_chegar));
    if (params?.search) qs.set('search', params.search);
    const q = qs.toString();
    return downloadAuthenticatedFile(
      `/vencimentos/export.xlsx${q ? `?${q}` : ''}`,
      'VENCIMENTOS.xlsx',
    );
  },
};


export const clientSuppliesApi = {
  list: (sellerId?: number, periodo?: { de?: string; ate?: string }) =>
    api.get<ClientSupply[]>('/client-supplies', {
      params: { seller_id: sellerId || undefined, de: periodo?.de || undefined, ate: periodo?.ate || undefined },
    }),
  movements: (sellerId?: number) =>
    api.get<ClientSupplyMovement[]>('/client-supplies/movements', { params: sellerId ? { seller_id: sellerId } : undefined }),
  create: (data: { name: string; count_from_date: string }) =>
    api.post<ClientSupply>('/client-supplies', data),
  update: (id: number, data: { name: string; count_from_date: string }) =>
    api.put<ClientSupply>(`/client-supplies/${id}`, data),
  remove: (id: number) => api.delete(`/client-supplies/${id}`),
  addEntry: (supplyId: number, data: { quantity: number; entry_date: string; note?: string }) =>
    api.post<ClientSupply>(`/client-supplies/${supplyId}/entries`, data),
  updateEntry: (entryId: number, data: { quantity: number; entry_date: string; note?: string }) =>
    api.put<ClientSupply>(`/client-supplies/entries/${entryId}`, data),
  removeEntry: (entryId: number) => api.delete<ClientSupply>(`/client-supplies/entries/${entryId}`),
  /** Balanço (23/09/2026): informa o saldo físico atual; o servidor lança o ajuste (sempre hoje). */
  setBalance: (supplyId: number, newBalance: number) =>
    api.post<ClientSupply>(`/client-supplies/${supplyId}/balance`, { new_balance: newBalance }),
  addRule: (supplyId: number, data: { rule_type: SupplyRuleType; sku?: string; box_key?: string; source_supply_id?: number; quantity: number }) =>
    api.post<ClientSupply>(`/client-supplies/${supplyId}/rules`, data),
  removeRule: (ruleId: number) => api.delete<ClientSupply>(`/client-supplies/rules/${ruleId}`),
};


// ── CRM comercial (23/09/2026) ───────────────────────────────────────────────
export type CrmAlert = 'atrasado' | 'hoje' | 'proximos2' | 'agendado' | 'sem_acao' | null;

export interface CrmLead {
  id: number;
  company: string;
  contact_name: string;
  role_title: string;
  email: string;
  phone: string;
  origin: string;
  owner_id: number | null;
  owner_name: string | null;
  first_contact_date: string | null;
  second_contact_date: string | null;
  third_contact_date: string | null;
  proposal_date: string | null;
  stage: string;
  next_action_type: string | null;
  next_action_date: string | null;
  alert: CrmAlert;
  closed_at: string | null;
  loss_reason: string | null;
  reactivation_date: string | null;
  notes: string;
  created_at: string;
  last_contact_date: string | null;
  days_since_last_contact: number | null;
  days_in_funnel: number;
  effective_count: number;
  has_responded: boolean;
  suggest_close: boolean;
  interactions?: CrmInteraction[];
}

export interface CrmInteraction {
  id: number;
  occurred_at: string;
  contact_type: string;
  channel: string;
  owner_name: string | null;
  summary: string;
  effective: boolean;
  responded: boolean;
  stage_after: string | null;
  next_action_type: string | null;
  next_action_date: string | null;
}

export interface CrmMeta {
  stages: string[];
  origins: string[];
  action_types: string[];
  loss_reasons: string[];
  loss_momento: string;
  contact_types: string[];
  channels: string[];
  outcomes: { key: string; label: string }[];
  owners: { id: number; name: string }[];
  me: number;
}

export interface CrmSuggestion {
  next_action_type: string;
  next_action_date: string;
  stage: string;
  reason: string;
  effective_count: number;
}

export interface CrmDashboardData {
  period: { from: string; to: string };
  kpis: {
    active: number; new_in_period: number; followup: number; proposals: number;
    negotiation: number; won: number; lost: number; overdue: number; no_action: number;
    conversion_pct: number | null; avg_days_to_close: number | null;
  };
  by_origin: { name: string; count: number }[];
  by_stage: { name: string; count: number }[];
  by_loss_reason: { name: string; count: number }[];
}

export interface CrmTodayData {
  today: string;
  overdue: CrmLead[];
  due_today: CrmLead[];
  next2: CrmLead[];
  no_action: CrmLead[];
  reactivate: CrmLead[];
}

export const crmApi = {
  meta: () => api.get<CrmMeta>('/crm/meta').then(r => r.data),
  addOrigin: (name: string) => api.post<{ origins: string[] }>('/crm/origins', { name }).then(r => r.data),
  leads: (params?: Record<string, any>) => api.get<CrmLead[]>('/crm/leads', { params }).then(r => r.data),
  lead: (id: number) => api.get<CrmLead>(`/crm/leads/${id}`).then(r => r.data),
  createLead: (body: Record<string, any>) => api.post<CrmLead>('/crm/leads', body).then(r => r.data),
  updateLead: (id: number, body: Record<string, any>) => api.put<CrmLead>(`/crm/leads/${id}`, body).then(r => r.data),
  changeStage: (id: number, body: Record<string, any>) => api.post<CrmLead>(`/crm/leads/${id}/stage`, body).then(r => r.data),
  reopen: (id: number) => api.post<CrmLead>(`/crm/leads/${id}/reopen`).then(r => r.data),
  suggest: (body: Record<string, any>) => api.post<CrmSuggestion>('/crm/suggest', body).then(r => r.data),
  addInteraction: (id: number, body: Record<string, any>) =>
    api.post<CrmLead>(`/crm/leads/${id}/interactions`, body).then(r => r.data),
  today: (params?: Record<string, any>) => api.get<CrmTodayData>('/crm/today', { params }).then(r => r.data),
  dashboard: (params?: Record<string, any>) => api.get<CrmDashboardData>('/crm/dashboard', { params }).then(r => r.data),
};

// ============================================================
// AGENDAMENTO DE INBOUND (23/10/2026)
// ============================================================

export type InboundStatus = 'AGENDADO' | 'RECEBIDO' | 'EM_CONFERENCIA' | 'CONFERIDO' | 'CANCELADO';
export type InboundPeriod = 'MANHA' | 'TARDE';

export interface InboundFileInfo { id: number; kind: 'PDF' | 'XML' | 'XLSX'; filename: string; size: number }
/** Produto de uma NF do agendamento (tela interna de Recebimentos). */
export interface InboundNfItem {
  sku: string; name: string; quantity: number; status: 'ok' | 'sem_cadastro' | 'descontinuado';
}
export interface InboundNf {
  id: number; nf_number: string; danfe_key: string; files: InboundFileInfo[];
  // `items` só na visão interna. O operador recebe `files` só com a DANFE (PDF) e não recebe danfe_key
  items?: InboundNfItem[]; items_skus?: number; items_units?: number;
}
export interface InboundStockRow { sku: string; name: string; expected: number; entered: number; divergent: boolean }
/** Aviso interno (só manager+ recebe). `link` leva à tela que resolve. */
export interface InboundWarning {
  type: 'seller_without_unit' | 'missing_product' | 'discontinued_sku';
  message: string;
  link: string;
  skus?: string[];
}
export interface InboundAppointment {
  id: number;
  seller_id: number;
  seller_name: string | null;
  scheduled_date: string;
  period: InboundPeriod;
  status: InboundStatus;
  overdue: boolean;
  nf_count: number;
  /** "Seus produtos têm validade?" — só com isto ligado há vencimentos/lotes. */
  has_expiry: boolean;
  unit_id?: number | null;
  warnings?: InboundWarning[];
  volumes?: number | null;
  volumes_unknown?: boolean;
  pallets?: number | null;
  pallets_unknown?: boolean;
  notes?: string | null;
  cancel_reason?: string | null;
  can_edit?: boolean;
  nfs?: InboundNf[];
  stock_summary?: InboundStockRow[];
  has_divergence?: boolean;
}

/** Revisão prévia (POST /inbound/analyze) — não grava nada. */
export type InboundItemStatus = 'ok' | 'sem_produto' | 'descontinuado';
export interface InboundExpiryRow { sku: string; expiry_date_text: string; quantity: number | null; lot_name?: string | null }
export interface InboundAnalyzeItem {
  sku: string; name: string; quantity: number; status: InboundItemStatus;
  prefill: { expiry_date_text: string; quantity: number | null; lot_name?: string | null }[];
}
export interface InboundAnalyzeNf {
  index: number; filename: string | null; nf_number: string | null; danfe_key: string | null;
  issuer: string | null; error: string | null; items: InboundAnalyzeItem[];
}

/** Vencimentos de um agendamento já criado (GET /inbound/{id}/expiry, só o seller). */
export interface InboundSavedExpiry {
  id: number; sku: string; expiry_date: string; quantity: number; lot_name: string | null;
}
export interface InboundExpiryNf {
  id: number; nf_number: string; items: InboundAnalyzeItem[]; lines: InboundSavedExpiry[];
}
export interface InboundExpiryDetail { has_expiry: boolean; editable: boolean; nfs: InboundExpiryNf[] }

/** Arquivos de uma NF no envio: nf{i}_pdf / nf{i}_xml / nf{i}_xlsx. */
export interface InboundNfFiles { pdf: File | null; xml: File | null; xlsx: File | null }

const INBOUND_UPLOAD = { timeout: 180000, headers: { 'Content-Type': 'multipart/form-data' } };

function inboundNfForm(form: FormData, i: number, f: Partial<InboundNfFiles>) {
  if (f.pdf) form.append(`nf${i}_pdf`, f.pdf);
  if (f.xml) form.append(`nf${i}_xml`, f.xml);
  if (f.xlsx) form.append(`nf${i}_xlsx`, f.xlsx);
}

export const inboundApi = {
  list: (params?: {
    status?: InboundStatus; seller_id?: number; unit_id?: number; no_unit?: boolean;
    date_from?: string; date_to?: string; limit?: number;
  }) => api.get<InboundAppointment[]>('/inbound', { params }),
  /** AGENDADO -> RECEBIDO (equipe interna, inclusive operador). Sem desfazer. */
  receive: (id: number) => api.post<InboundAppointment>(`/inbound/${id}/receive`),
  get: (id: number) => api.get<InboundAppointment>(`/inbound/${id}`),
  summary: () => api.get<{ week_scheduled: number; overdue: number; badge: number }>('/inbound/summary'),
  create: (data: {
    scheduled_date: string; period: InboundPeriod;
    volumes: number | null; volumes_unknown: boolean;
    pallets: number | null; pallets_unknown: boolean;
    notes: string; nfs: InboundNfFiles[];
    has_expiry: boolean;
    expiry?: Record<number, InboundExpiryRow[]>;
  }) => {
    const form = new FormData();
    form.append('has_expiry', String(data.has_expiry));
    if (data.expiry && Object.keys(data.expiry).length > 0) {
      form.append('expiry_json', JSON.stringify(data.expiry));
    }
    form.append('scheduled_date', data.scheduled_date);
    form.append('period', data.period);
    form.append('volumes', data.volumes == null ? '' : String(data.volumes));
    form.append('volumes_unknown', String(data.volumes_unknown));
    form.append('pallets', data.pallets == null ? '' : String(data.pallets));
    form.append('pallets_unknown', String(data.pallets_unknown));
    form.append('notes', data.notes);
    data.nfs.forEach((f, i) => inboundNfForm(form, i, f));
    return api.post<InboundAppointment>('/inbound', form, INBOUND_UPLOAD);
  },
  analyze: (nfs: InboundNfFiles[]) => {
    const form = new FormData();
    nfs.forEach((f, i) => { if (f.xml) form.append(`nf${i}_xml`, f.xml); });
    return api.post<{ nfs: InboundAnalyzeNf[] }>('/inbound/analyze', form, INBOUND_UPLOAD);
  },
  update: (id: number, data: {
    scheduled_date?: string; period?: InboundPeriod;
    volumes?: number | null; volumes_unknown?: boolean;
    pallets?: number | null; pallets_unknown?: boolean; notes?: string;
    has_expiry?: boolean;
  }) => api.put<InboundAppointment>(`/inbound/${id}`, data),
  getExpiry: (id: number) => api.get<InboundExpiryDetail>(`/inbound/${id}/expiry`),
  /** Substitui os vencimentos "a chegar" de uma NF (só em Agendado). */
  saveExpiry: (id: number, nfId: number, items: InboundExpiryRow[]) =>
    api.put(`/inbound/${id}/nfs/${nfId}/expiry-items`, { items }),
  cancel: (id: number, reason?: string) =>
    api.post<InboundAppointment>(`/inbound/${id}/cancel`, { reason: reason || null }),
  addNf: (id: number, files: InboundNfFiles) => {
    const form = new FormData();
    inboundNfForm(form, 0, files);
    return api.post<InboundAppointment>(`/inbound/${id}/nfs`, form, INBOUND_UPLOAD);
  },
  replaceFiles: (id: number, nfId: number, files: Partial<InboundNfFiles>) => {
    const form = new FormData();
    inboundNfForm(form, 0, files);
    return api.put<InboundAppointment>(`/inbound/${id}/nfs/${nfId}/files`, form, INBOUND_UPLOAD);
  },
  removeNf: (id: number, nfId: number) => api.delete<InboundAppointment>(`/inbound/${id}/nfs/${nfId}`),
  downloadFile: (fileId: number, filename: string) =>
    downloadAuthenticatedFile(`/inbound/files/${fileId}`, filename),
  /** Folha de conferência da equipe: uma NF (`nfId`) ou todas as do agendamento. */
  downloadConferenceSheet: (id: number, nfId?: number) =>
    downloadAuthenticatedFile(
      `/inbound/${id}/conference-pdf${nfId ? `?nf_id=${nfId}` : ''}`, `CONFERENCIA_${id}.pdf`),
};


// ─── SKUs não bipados (Portal do seller, Dez/2026) ───────────────────────────
export type UnscannedKind = 'SEM_LEITURA' | 'SEM_CODIGO';
export interface UnscannedSummaryRow { sku: string; product_name: string; nfs: number; unidades: number; }
export interface UnscannedDetailRow {
  id: number; nf_number: string; date: string | null; sku: string; product_name: string;
  kind: UnscannedKind; qty_expected: number; qty_scanned: number; qty_unscanned: number; order_status: string;
}
export interface UnscannedParams { date_from?: string; date_to?: string; kind?: UnscannedKind | ''; seller_id?: number; }
export const sellerUnscannedApi = {
  summary: (p: UnscannedParams) =>
    api.get<{ rows: UnscannedSummaryRow[]; date_from: string; date_to: string }>('/seller-unscanned/summary', { params: { ...p, kind: p.kind || undefined } }),
  detail: (p: UnscannedParams) =>
    api.get<{ rows: UnscannedDetailRow[]; total: number; truncated: boolean }>('/seller-unscanned/detail', { params: { ...p, kind: p.kind || undefined } }),
};
