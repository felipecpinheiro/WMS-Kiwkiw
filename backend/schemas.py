"""
WMS Kiwkiw - Schemas Pydantic
Define os contratos de entrada/saída da API (validação e serialização).
"""

from pydantic import BaseModel, EmailStr, Field, field_validator, computed_field
from typing import Optional, List, Any
from datetime import date, datetime
from enum import Enum


# ============================================================
# AUTH
# ============================================================

class LoginRequest(BaseModel):
    email: str
    password: str

class Token(BaseModel):
    access_token: str
    token_type: str
    role: str
    user_id: int
    name: str
    unit_id: Optional[int] = None
    seller_id: Optional[int] = None
    force_password_change: bool = False

class TokenData(BaseModel):
    user_id: Optional[int] = None
    role: Optional[str] = None
    unit_id: Optional[int] = None
    seller_id: Optional[int] = None
    seller_ids: Optional[List[int]] = None
    seller_scope: str = "sellers"

class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


# ── Acesso protegido ao Financeiro (02/09/2026) ────────────────────────────

class BillingAccessRequestOut(BaseModel):
    enviado: bool
    expira_em_seg: int

class BillingPaidIn(BaseModel):
    paid: bool

class BillingAccessVerifyIn(BaseModel):
    codigo: str

class BillingAccessVerifyOut(BaseModel):
    liberado_ate: str

class BillingAccessStatusOut(BaseModel):
    ativo: bool
    liberado_ate: Optional[str] = None
    bloqueado_ate: Optional[str] = None


# ============================================================
# USUÁRIOS
# ============================================================

class UserCreate(BaseModel):
    name: str
    email: EmailStr
    password: str
    role: str = "operator"
    unit_id: Optional[int] = None
    seller_id: Optional[int] = None
    seller_ids: Optional[List[int]] = None  # grupo de sellers (manager/operator)
    seller_scope: str = "sellers"           # 'sellers' | 'unit'

class UserUpdate(BaseModel):
    name: Optional[str] = None
    email: Optional[EmailStr] = None
    password: Optional[str] = None
    role: Optional[str] = None
    unit_id: Optional[int] = None
    seller_id: Optional[int] = None        # seller principal (client)
    seller_ids: Optional[List[int]] = None  # grupo de sellers (manager/operator)
    seller_scope: Optional[str] = None      # 'sellers' | 'unit'
    active: Optional[bool] = None
    force_password_change: Optional[bool] = None

class UserResponse(BaseModel):
    id: int
    name: str
    email: str
    role: str
    unit_id: Optional[int] = None
    unit_name: Optional[str] = None    # nome da unidade (enriquecido no router)
    seller_id: Optional[int] = None    # seller principal (client)
    seller_name: Optional[str] = None  # nome do seller principal
    seller_ids: List[int] = []         # grupo de sellers (manager/operator)
    seller_names: List[str] = []       # nomes dos sellers do grupo
    seller_scope: str = "sellers"      # 'sellers' | 'unit'
    active: bool
    force_password_change: bool = False
    created_at: datetime
    last_login: Optional[datetime] = None

    class Config:
        from_attributes = True


# ============================================================
# UNIDADES
# ============================================================

class UnitCreate(BaseModel):
    name: str
    code: Optional[str] = None
    location: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    responsible: Optional[str] = None
    phone: Optional[str] = None

class UnitUpdate(BaseModel):
    name: Optional[str] = None
    code: Optional[str] = None
    location: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    responsible: Optional[str] = None
    phone: Optional[str] = None
    active: Optional[bool] = None

class UnitResponse(BaseModel):
    id: int
    name: str
    code: Optional[str] = None
    location: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    responsible: Optional[str] = None
    phone: Optional[str] = None
    active: bool
    # Lista de IDs dos sellers associados (para o frontend)
    seller_ids: Optional[List[int]] = None

    class Config:
        from_attributes = True


# ============================================================
# SELLERS
# ============================================================

class SellerCreate(BaseModel):
    name: str
    trade_name: Optional[str] = None   # se omitido, usa name
    cnpj: Optional[str] = None
    email: Optional[str] = None
    contact_email: Optional[str] = None
    code: Optional[str] = None
    active: Optional[bool] = True
    unit_id: Optional[int] = None
    # Campos comerciais / cobrança
    caixa_b2b: Optional[float] = None
    manuseio_b2b: Optional[float] = None
    qtd_franquia_b2b: Optional[int] = None
    valor_adicional_b2b: Optional[float] = None
    num_min_pedidos: Optional[int] = None
    preco_unitario: Optional[float] = None
    caixa_inclusa: Optional[bool] = False
    seguro_incluso: Optional[bool] = False
    armazenagem_incluso: Optional[bool] = False
    valor_segurado: Optional[float] = None
    franquia: Optional[float] = None
    preco_adicional: Optional[float] = None
    caixa1: Optional[str] = None
    caixa2: Optional[str] = None
    caixa3: Optional[str] = None
    caixa4: Optional[str] = None
    caixa5: Optional[str] = None
    caixa6: Optional[str] = None
    caixa7: Optional[str] = None
    caixa8: Optional[str] = None
    manuseio: Optional[float] = None
    caixa_prop: Optional[bool] = False
    mes_reajuste: Optional[int] = None
    unit_name: Optional[str] = None
    contact_name: Optional[str] = None
    contact_phone: Optional[str] = None
    # Outros apelidos para match automático na importação (separados por ";")
    other_aliases: Optional[str] = None

class SellerUpdate(BaseModel):
    name: Optional[str] = None
    trade_name: Optional[str] = None
    cnpj: Optional[str] = None
    email: Optional[str] = None
    contact_email: Optional[str] = None
    code: Optional[str] = None
    active: Optional[bool] = None      # campo canônico no modelo DB
    # Campos comerciais / cobrança
    caixa_b2b: Optional[float] = None
    manuseio_b2b: Optional[float] = None
    qtd_franquia_b2b: Optional[int] = None
    valor_adicional_b2b: Optional[float] = None
    num_min_pedidos: Optional[int] = None
    preco_unitario: Optional[float] = None
    caixa_inclusa: Optional[bool] = None
    seguro_incluso: Optional[bool] = None
    armazenagem_incluso: Optional[bool] = None
    valor_segurado: Optional[float] = None
    franquia: Optional[float] = None
    preco_adicional: Optional[float] = None
    caixa1: Optional[str] = None
    caixa2: Optional[str] = None
    caixa3: Optional[str] = None
    caixa4: Optional[str] = None
    caixa5: Optional[str] = None
    caixa6: Optional[str] = None
    caixa7: Optional[str] = None
    caixa8: Optional[str] = None
    manuseio: Optional[float] = None
    caixa_prop: Optional[bool] = None
    mes_reajuste: Optional[int] = None
    unit_name: Optional[str] = None
    contact_name: Optional[str] = None
    contact_phone: Optional[str] = None
    # Outros apelidos para match automático na importação (separados por ";")
    other_aliases: Optional[str] = None
    unit_id: Optional[int] = None

class SellerResponse(BaseModel):
    id: int
    name: str
    trade_name: str
    cnpj: Optional[str] = None
    email: Optional[str] = None
    unit_id: Optional[int] = None
    active: bool
    # Campos comerciais / cobrança
    caixa_b2b: Optional[float] = None
    manuseio_b2b: Optional[float] = None
    qtd_franquia_b2b: Optional[int] = None
    valor_adicional_b2b: Optional[float] = None
    num_min_pedidos: Optional[int] = None
    preco_unitario: Optional[float] = None
    caixa_inclusa: Optional[bool] = False
    seguro_incluso: Optional[bool] = False
    armazenagem_incluso: Optional[bool] = False
    valor_segurado: Optional[float] = None
    franquia: Optional[float] = None
    preco_adicional: Optional[float] = None
    caixa1: Optional[str] = None
    caixa2: Optional[str] = None
    caixa3: Optional[str] = None
    caixa4: Optional[str] = None
    caixa5: Optional[str] = None
    caixa6: Optional[str] = None
    caixa7: Optional[str] = None
    caixa8: Optional[str] = None
    manuseio: Optional[float] = None
    caixa_prop: Optional[bool] = False
    mes_reajuste: Optional[int] = None
    unit_name: Optional[str] = None       # legado (campo texto direto do seller)
    unit_display_name: Optional[str] = None  # derivado do relacionamento unit FK
    contact_name: Optional[str] = None
    contact_phone: Optional[str] = None
    contact_email: Optional[str] = None
    code: Optional[str] = None
    # Outros apelidos para match automático na importação (separados por ";")
    other_aliases: Optional[str] = None
    # Caixa padrão no Scanner (05/11/2026)
    default_box: Optional[str] = None
    # Estatísticas de SKU (enriquecidas pelo list_sellers)
    total_skus: Optional[int] = 0
    skus_with_stock: Optional[int] = 0

    class Config:
        from_attributes = True

    @computed_field  # type: ignore[misc]
    @property
    def is_active(self) -> bool:
        """
        Alias de `active` exposto ao frontend.
        Antes era `is_active: Optional[bool] = True` — campo solto que sempre
        retornava True porque o ORM não possui o atributo `is_active`. Resultado:
        botões Inativar/Excluir de seller pareciam não funcionar (status nunca
        mudava na tela). @computed_field garante que reflete o valor real de `active`.
        """
        return self.active


# ============================================================
# PRODUTOS
# ============================================================

class ProductCreate(BaseModel):
    seller_id: int
    sku: str
    name: str
    barcode_seller: Optional[str] = None
    unit_value: Optional[float] = 0.0
    box_type: Optional[str] = None
    is_input: Optional[bool] = False

class ProductUpdate(BaseModel):
    name: Optional[str] = None
    barcode_seller: Optional[str] = None
    unit_value: Optional[float] = None
    box_type: Optional[str] = None
    is_input: Optional[bool] = None
    photo_url: Optional[str] = None
    active: Optional[bool] = None

class ProductResponse(BaseModel):
    id: int
    seller_id: int
    seller_name: Optional[str] = None
    sku: str
    name: str
    barcode_seller: Optional[str] = None
    unit_value: float
    box_type: Optional[str] = None
    is_input: bool = False
    photo_url: Optional[str] = None
    active: bool

    class Config:
        from_attributes = True


# ============================================================
# KITS
# ============================================================

class KitItemCreate(BaseModel):
    component_sku: str
    component_name: Optional[str] = None
    quantity: int = 1

class KitCreate(BaseModel):
    seller_id: int
    kit_sku: str
    kit_name: str
    items: List[KitItemCreate]

class KitItemResponse(BaseModel):
    id: int
    component_sku: str
    component_name: Optional[str] = None
    quantity: int

    class Config:
        from_attributes = True

class KitResponse(BaseModel):
    id: int
    seller_id: int
    seller_name: Optional[str] = None
    kit_sku: str
    kit_name: str
    items: List[KitItemResponse] = []
    active: bool

    class Config:
        from_attributes = True


# ============================================================
# ALGORITMO DE CAIXA
# ============================================================

class BoxRuleCreate(BaseModel):
    seller_id: int
    num_products: int
    score: int
    box_type: str

class BoxRuleResponse(BaseModel):
    id: int
    seller_id: int
    num_products: int
    score: int
    box_type: str

    class Config:
        from_attributes = True


# ============================================================
# PEDIDOS
# ============================================================

class OrderItemCreate(BaseModel):
    sku: str
    product_name: str
    quantity: int

class OrderCreate(BaseModel):
    erp_code: Optional[str] = None
    nf_number: str
    customer_name: str
    order_date: date
    seller_id: int
    unit_id: Optional[int] = None
    carrier: Optional[str] = None
    expedition_date: Optional[date] = None
    nature: Optional[str] = None
    danfe_key: Optional[str] = None
    file_type: str = "saida"
    for_billing: bool = True
    items: List[OrderItemCreate] = []

class OrderItemResponse(BaseModel):
    id: int
    sku: str
    product_name: str
    quantity: int
    is_kit_component: bool
    original_kit_sku: Optional[str] = None
    scanned_qty: int = 0

    class Config:
        from_attributes = True

class OrderResponse(BaseModel):
    id: int
    erp_code: Optional[str] = None
    nf_number: str
    customer_name: str
    order_date: date
    seller_id: int
    seller_name: Optional[str] = None
    unit_id: Optional[int] = None
    carrier: Optional[str] = None
    status: str
    expedition_date: Optional[date] = None
    nature: Optional[str] = None
    danfe_key: Optional[str] = None
    for_billing: bool
    imported_at: datetime
    session_id: Optional[int] = None
    # Vazio = a NF ainda não baixou estoque (falta transportadora ou produto
    # cadastrado). Ver services/stock_manager.py — 06/08/2026.
    stock_applied_at: Optional[datetime] = None
    items: List[OrderItemResponse] = []

    class Config:
        from_attributes = True


# ============================================================
# SESSÕES DE SEPARAÇÃO
# ============================================================

class PickingSessionCreate(BaseModel):
    session_date: date
    unit_id: int
    seller_id: Optional[int] = None
    source_file: Optional[str] = None

class PickingSessionResponse(BaseModel):
    id: int
    session_date: date
    unit_id: int
    seller_id: Optional[int] = None
    status: str
    total_orders: int
    completed_orders: int
    check_transport: bool
    check_separation: bool
    check_planning: bool
    check_stock: bool
    all_checks_ok: bool
    separation_pdf: Optional[str] = None
    expedition_pdf: Optional[str] = None
    created_at: datetime
    # Configurações de nível de arquivo (herdadas por todos os pedidos da sessão)
    file_type: Optional[str] = "Saída"
    for_billing: Optional[bool] = True
    source_file: Optional[str] = None
    sellers: List[str] = []

    class Config:
        from_attributes = True

    @classmethod
    def from_orm_with_checks(cls, session):
        # Extrai enums via .value para evitar 'OrderStatus.PENDING' no JSON
        ft = getattr(session, "file_type", None)
        if ft is not None and hasattr(ft, "value"):
            ft = ft.value
        status = session.status
        if status is not None and hasattr(status, "value"):
            status = status.value
        data = {
            "id": session.id,
            "session_date": session.session_date,
            "unit_id": session.unit_id,
            "seller_id": session.seller_id,
            "status": str(status) if status is not None else "pending",
            "total_orders": session.total_orders,
            "completed_orders": session.completed_orders,
            "check_transport": session.check_transport,
            "check_separation": session.check_separation,
            "check_planning": session.check_planning,
            "check_stock": session.check_stock,
            "all_checks_ok": session.all_checks_ok,
            "separation_pdf": session.separation_pdf,
            "expedition_pdf": session.expedition_pdf,
            "created_at": session.created_at,
            "file_type": ft or "Saída",
            "for_billing": bool(getattr(session, "for_billing", True)),
            "source_file": getattr(session, "source_file", None),
            "sellers": list({
                o.seller.trade_name
                for o in getattr(session, "orders", [])
                if o.seller and o.seller.trade_name
            }),
        }
        return cls(**data)


class PickingSessionConfigUpdate(BaseModel):
    """Payload para reconfigurar tipo/faturamento de uma sessão já importada."""
    file_type: Optional[str] = None  # 'Entrada' | 'Saída'
    for_billing: Optional[bool] = None


# ============================================================
# BIPAGEM (SCANNING)
# ============================================================

class ScanRequest(BaseModel):
    """Payload enviado quando operador escaneia um código de barras."""
    session_id: int
    order_id: int
    barcode: str
    operator_id: int
    # Quantidade bipada de uma vez. Só é aceita > 1 em NF de ENTRADA — numa caixa
    # com 1.000 itens iguais, bipar unidade a unidade é inviável. O default 1
    # mantém qualquer chamada anterior funcionando sem alteração.
    quantity: int = 1

class ScanResponse(BaseModel):
    """Resposta ao scan: OK, ERRO, COMPLETO, etc."""
    success: bool
    message: str
    status: str                          # "ok", "error", "order_complete", "session_complete",
                                          # "awaiting_box" (saída 100% bipada, falta caixa — ver
                                          # process_scan em routers/scanning.py)
    sku: Optional[str] = None
    product_name: Optional[str] = None
    photo_url: Optional[str] = None
    items_remaining: int = 0
    order_progress: Optional[dict] = None
    # Quanto ESTE bipe passou do que a NF previa (só ocorre em Entrada).
    # 0 = bipe normal. > 0 = chegou mais do que a NF dizia: a tela avisa o
    # operador para comunicar a empresa. Ver process_scan em routers/scanning.py.
    over_quantity: int = 0
    # Controle de Vencimentos — Fase 3 (03/11/2026). Alocação FEFO do SKU
    # bipado, só leitura. `allocation_hint` é a lista
    # [{expiry_date, quantity, vencido}] ordenada por data. `has_vencido=True`
    # quando qualquer alocação daquele SKU usou um vencimento vencido — o
    # Scanner dispara o toast grande (não bloqueia, mantém operador bipando).
    allocation_hint: Optional[List[dict]] = None
    has_vencido: bool = False

class InterruptReasonIn(BaseModel):
    """Um motivo escolhido na lista (código fixo + SKUs quando o motivo pede)."""
    code: str
    skus: List[str] = []


class InterruptRequest(BaseModel):
    session_id: int
    order_id: int
    operator_id: int
    # 15/10/2026 — formato antigo (texto livre). Telas desatualizadas ainda
    # mandam isto; o servidor recusa e pede para atualizar a tela.
    reason: Optional[str] = None
    # 16/10/2026 — lista de motivos (ver INTERRUPT_REASONS em routers/scanning.py)
    reasons: Optional[List[InterruptReasonIn]] = None
    other_text: Optional[str] = None

class ScanningLogResponse(BaseModel):
    id: int
    session_id: int
    order_id: int
    sku: str
    barcode_scanned: str
    quantity: int
    operator_id: int
    operator_name: Optional[str] = None
    timestamp: datetime
    is_interrupted: bool
    is_error: bool
    error_message: Optional[str] = None

    class Config:
        from_attributes = True


# ============================================================
# ESTOQUE
# ============================================================

class StockMovementCreate(BaseModel):
    seller_id: int
    sku: str
    product_name: Optional[str] = None
    movement_date: date
    movement_type: str  # "Entrada" ou "Saída"
    quantity: int
    nf_number: Optional[str] = None
    nature: Optional[str] = None
    observation: Optional[str] = None

class StockPositionResponse(BaseModel):
    id: int
    seller_id: int
    sku: str
    product_name: Optional[str] = None
    initial_stock: int
    total_in: int
    total_out: int
    current_stock: int
    unit_value: float
    level: Optional[str] = None
    supply_type: Optional[str] = None
    updated_at: datetime

    class Config:
        from_attributes = True


# ============================================================
# DASHBOARD / COCKPIT
# ============================================================

class DashboardStats(BaseModel):
    """Dados para o cockpit gerencial do dia."""
    today: date
    total_orders_today: int
    orders_completed: int
    orders_pending: int
    orders_scanning: int
    completion_rate: float
    active_sessions: int
    units_summary: List[dict]
    sellers_with_orders: List[dict]
    sellers_no_orders: List[dict] = []    # sellers ativos sem pedidos hoje
    sessions_today: List[dict] = []       # histórico de uploads do dia
    recent_scans: List[dict]
    alerts: List[dict]
    operators_summary: List[dict] = []    # agrupamento por operador
    orders_no_operator: int = 0            # pedidos sem nenhum scan no dia
    checks: dict = {
        "transport": False,
        "separation": False,
        "planning": False,
        "stock": False,
        "products_registered": True,
        "missing_products": [],
        "all_ok": False,
    }

class SellerDashboard(BaseModel):
    """Dados para o cockpit do seller."""
    seller_id: int
    seller_name: str
    date_from: date
    date_to: date
    total_orders: int
    orders_completed: int
    orders_pending: int
    completion_rate: float
    recent_orders: List[dict]
    stock_alerts: List[dict]


class SellerAnalytics(BaseModel):
    """Aba Dashboard do portal do seller — janelas fixas (hoje / 30d / 12m / estoque)."""
    seller_id: int
    today: dict
    orders_per_day: List[dict]
    nfs_per_month: List[dict]
    stock_summary: dict
    rupture_soon: List[dict]


class SellerTopSkus(BaseModel):
    """SKUs mais vendidos (saídas) do seller no período — aba Dashboard do portal."""
    seller_id: int
    date_from: date
    date_to: date
    limit: int
    rows: List[dict]


# ============================================================
# BULK IMPORT / SCANNING AUXILIARES
# ============================================================

class ProductBulkItem(BaseModel):
    sku: str
    seller_name: str  # será matched ao seller por name/trade_name
    name: str
    unit_value: Optional[float] = None
    box_type: Optional[str] = None
    barcode_seller: Optional[str] = None

class KitComponentBulk(BaseModel):
    sku: str
    quantity: int = 1

class KitBulkItem(BaseModel):
    seller_name: str
    kit_sku: str
    components: List[KitComponentBulk]

class KitBulkImport(BaseModel):
    items: List[KitBulkItem]

class OpenByNfeRequest(BaseModel):
    nfe_key: str = ""
    operator_id: Optional[int] = None
    force_seller_lock: bool = False
    # NF clicada na lista da bipagem (etiqueta que não lê). Quando vem, abre
    # exatamente este pedido, sem procurar pela chave/número.
    order_id: Optional[int] = None


# ============================================================
# IMPORTAÇÃO
# ============================================================



class BillingConfigCreate(BaseModel):
    seller_id: int
    config_key: str
    config_value: Optional[str] = None
    valid_from: Optional[date] = None
    valid_to: Optional[date] = None


class BillingConfigResponse(BaseModel):
    id: int
    seller_id: int
    config_key: str
    config_value: Optional[str] = None
    valid_from: Optional[date] = None
    valid_to: Optional[date] = None

    class Config:
        from_attributes = True

# ── Faturamento reescrito (31/08/2026) ──────────────────────────────────────

class BillingSellerParamsIn(BaseModel):
    preco_unitario: float = 0.0
    min_pedidos: int = 0
    valor_minimo_b2c: float = 0.0   # mínimo do plano em R$ (01/10/2026); 0 = sem
    # Recebimentos de carga (23/10/2026): cobra valor_recebimento por recebimento
    # acima da franquia. 0 e 0 = sem cobrança.
    franquia_recebimentos: int = Field(0, ge=0, le=100000)
    valor_recebimento: float = Field(0.0, ge=0, le=1000000)
    # SKUs com saldo (30/11/2026): cobra valor_sku_adicional por SKU acima da
    # franquia. Opcionais de propósito: uma tela antiga (sem F5) não manda os
    # campos, e o servidor mantém o que está gravado em vez de zerar.
    franquia_skus: Optional[int] = Field(None, ge=0, le=1000000)
    valor_sku_adicional: Optional[float] = Field(None, ge=0, le=1000000)
    manuseio_b2b: float = 0.0
    valor_caixa_b2b: float = 0.0
    adic_produto_b2b: float = 0.0
    franquia_produtos_b2b: int = 15
    limite_itens_b2b: int = 0
    tipos_caixa_inclusos: str = ""
    cota_caixas_mes: int = 0
    franquia_m3: float = 0.0
    preco_m3: float = 0.0
    seguro_incluso: bool = False
    aliquota_seguro: float = 0.30
    armazenagem_inclusa: bool = False
    # Unificação de 01/09/2026: valor segurado e cubagem viraram parâmetros do
    # seller (editáveis tanto na aba Comercial quanto no Faturamento do mês aberto).
    valor_segurado: float = 0.0
    cubagem_m3: float = 0.0
    # Cobrança por faixa de pedidos B2C (09/09/2026). faixas_pedidos = JSON:
    # [{"de":100,"ate":200,"preco":30.0}, ...] (contíguas). Validado no router.
    usar_faixas_pedidos: bool = False
    faixas_pedidos: str = ""
    # Metadado (09/09/2026): mês de início do contrato ('YYYY-MM' ou vazio).
    # Não entra no cálculo — só no aviso de reajuste. Validado no router.
    inicio_contrato: str = ""


class BillingSellerParamsOut(BillingSellerParamsIn):
    seller_id: int

    class Config:
        from_attributes = True


class BillingBoxPriceItem(BaseModel):
    box_key: str
    price: Optional[float] = None


class BillingBoxPricesIn(BaseModel):
    prices: List[BillingBoxPriceItem]


class BillingSellerBoxPricesIn(BaseModel):
    prices: List[BillingBoxPriceItem]


class SellerOwnBoxItem(BaseModel):
    box_key: str
    enabled: bool = True
    label: Optional[str] = None


class SellerOwnBoxesIn(BaseModel):
    boxes: List[SellerOwnBoxItem]


class BillingAdjustmentIn(BaseModel):
    descricao: str = ""
    obs: str = ""
    sign: int = 1
    valor: float = 0.0
    # Repetir nos meses seguintes (02/10/2026). `repeat_key` é gerado pelo servidor.
    repetir: bool = False
    repeat_key: Optional[str] = None


class BillingNFOverrideIn(BaseModel):
    order_id: int
    channel_override: Optional[str] = None   # 'b2c' | 'b2b' | None
    b2b_adicional: Optional[float] = None
    note: Optional[str] = None


class BillingClosingDraftIn(BillingSellerParamsIn):
    # cubagem_m3 e valor_segurado são herdados de BillingSellerParamsIn desde a
    # unificação de 01/09/2026 — o rascunho do mês grava tudo no default do seller.
    adjustments: List[BillingAdjustmentIn] = []
    nf_overrides: List[BillingNFOverrideIn] = []


class ClientSupplyRuleIn(BaseModel):
    rule_type: str            # 'PER_ORDER' | 'SKU_OCCURRENCE' | 'SKU_QUANTITY' | 'BOX_OCCURRENCE' | 'SUPPLY_OCCURRENCE'
    sku: Optional[str] = None
    box_key: Optional[str] = None            # obrigatório para BOX_OCCURRENCE
    source_supply_id: Optional[int] = None   # obrigatório para SUPPLY_OCCURRENCE
    quantity: int = 1


class ClientSupplyRuleOut(ClientSupplyRuleIn):
    id: int
    source_supply_name: Optional[str] = None
    box_label: Optional[str] = None          # nome da caixa para este seller (exibição)

    class Config:
        from_attributes = True


class ClientSupplyEntryIn(BaseModel):
    quantity: int
    entry_date: date
    note: str = ""


class ClientSupplyEntryOut(ClientSupplyEntryIn):
    id: int
    is_balance: bool = False

    class Config:
        from_attributes = True


class ClientSupplyBalanceIn(BaseModel):
    """Balanço (23/09/2026): seller informa o saldo físico atual; o servidor
    lança o ajuste (pode ser negativo) para que o saldo estimado passe a bater.
    Sempre datado de hoje — não aceita data retroativa, de propósito."""
    new_balance: int


class ClientSupplyIn(BaseModel):
    name: str
    count_from_date: date


class ClientSupplyOut(BaseModel):
    id: int
    seller_id: int
    name: str
    count_from_date: date
    locked: bool
    box_key: Optional[str] = None
    box_disabled: bool = False        # caixa própria desligada: números vêm zerados
    entries: List[ClientSupplyEntryOut] = []
    rules: List[ClientSupplyRuleOut] = []
    total_entradas: int
    consumo_estimado: int
    saldo_estimado: int
    # Só diferem do total quando a listagem recebe `de`/`ate` (25/10/2026).
    entradas_periodo: int = 0
    consumo_periodo: int = 0

    class Config:
        from_attributes = True


class ClientSupplyMovementOut(BaseModel):
    # Nome do campo NÃO pode ser "date" — colide com o tipo `date` importado no
    # topo do arquivo e faz o pydantic resolver a anotação como NoneType (erro
    # real pego em teste: "Input should be None" em toda linha da resposta).
    movement_date: Optional[date] = None
    type: str              # 'entrada' | 'balanco' | 'consumo'
    supply_id: int
    supply_name: str
    quantity: int
    note: Optional[str] = None
    nf_number: Optional[str] = None
    rule_desc: Optional[str] = None


class DuplicateOrderInfo(BaseModel):
    """Detalhe de um pedido já existente detectado na importação."""
    nf_number: str
    seller_name: str
    existing_order_id: Optional[int] = None
    existing_session_id: Optional[int] = None
    existing_imported_at: Optional[datetime] = None
    # 09/11/2026 — número como está gravado (pode diferir só no zero à esquerda),
    # status da NF existente e itens das duas NFs para o modal comparar.
    existing_nf_number: Optional[str] = None
    existing_status: Optional[str] = None
    existing_items: List[dict] = []
    new_items: List[dict] = []
    items_match: Optional[bool] = None


class InactiveSellerInfo(BaseModel):
    """Seller inativo referenciado por linhas do arquivo sendo importado."""
    seller_id: int
    seller_name: str
    nf_numbers: List[str] = []


class UnmatchedSellerInfo(BaseModel):
    """Nome de seller no arquivo que não bateu com nenhum cadastro (ativo ou inativo)."""
    seller_name: str
    nf_numbers: List[str] = []


class MissingCarrierOrderInfo(BaseModel):
    """Pedido importado sem transportadora — bloqueia bipagem e PDFs até ser preenchido."""
    order_id: int
    session_id: int
    nf_number: str
    seller_name: str
    customer_name: Optional[str] = None


class NegativeStockInfo(BaseModel):
    """SKU que ficou negativo após a baixa de estoque da importação."""
    seller_id: int
    seller_name: Optional[str] = None
    sku: str
    product_name: Optional[str] = None
    current_stock: int = 0          # posição depois da baixa
    applied_qty: int = 0            # delta assinado desta importação
    was_negative_before: bool = False


class PendingStockOrderInfo(BaseModel):
    """NF que NÃO baixou estoque na importação e o motivo."""
    order_id: int
    nf_number: str
    seller_id: int
    seller_name: Optional[str] = None
    customer_name: Optional[str] = None
    missing_carrier: bool = False
    missing_skus: List[str] = []
    # SKUs descontinuados (13/09/2026) que estão travando esta NF — separado de
    # missing_skus de propósito: o SKU já tem produto, só está bloqueado. Ver
    # CLAUDE.md, seção "SKUs Descontinuados". Populado em 14/09/2026 (antes o
    # dado existia em evaluate_orders_for_stock mas nunca chegava aqui — a NF
    # aparecia travada sem dizer o motivo).
    discontinued_skus: List[str] = []
    # True = nada bloqueia mais esta NF (transportadora ok, SKUs cadastrados),
    # mas ela nunca foi reaplicada — fica "presa" sem motivo visível (19/08/2026).
    # Acontece quando o SKU que faltava foi cadastrado por um caminho em lote
    # que não chama release_pending_orders_for_sku. Ver POST /pending-stock/retry.
    can_apply: bool = False


class MissingSkuLineInfo(BaseModel):
    """Linha do arquivo com NF/seller identificados mas SKU vazio — bloqueia o import inteiro."""
    nf_number: str
    seller_name: str
    customer_name: Optional[str] = None
    product_name: Optional[str] = None


class MissingProductInfo(BaseModel):
    """SKU sem produto cadastrado que está segurando a baixa de estoque."""
    seller_id: int
    seller_name: Optional[str] = None
    sku: str
    product_name: Optional[str] = None
    nf_numbers: List[str] = []


class DiscontinuedStockInfo(BaseModel):
    """SKU descontinuado que está segurando a baixa de estoque (14/09/2026)."""
    seller_id: int
    seller_name: Optional[str] = None
    sku: str
    nf_numbers: List[str] = []


class StockApplyReport(BaseModel):
    """Resultado da baixa de estoque — usado no import e no destravamento."""
    applied_orders: int = 0
    pending_orders: List[PendingStockOrderInfo] = []
    missing_products: List[MissingProductInfo] = []
    discontinued_products: List[DiscontinuedStockInfo] = []
    negatives: List[NegativeStockInfo] = []


class PendingStockRetryRequest(BaseModel):
    """
    POST /orders/pending-stock/retry (19/08/2026).

    order_ids=None reavalia TODAS as NFs pendentes no recorte atual — pensado
    para o botão "Tentar novamente" do aviso do Dashboard, sobre a lista com
    can_apply=true (nada bloqueia, só nunca foi reaplicada). Passar uma lista
    explícita restringe a essas NFs; qualquer id fora do recorte pendente
    atual é simplesmente ignorado — nunca reaplica a mesma NF duas vezes.
    """
    order_ids: Optional[List[int]] = None


# ============================================================
# RESOLUÇÃO EM LOTE DAS PENDÊNCIAS DE ESTOQUE (10/08/2026)
# ============================================================
# Subir arquivo é o core da operação: parar tudo para completar transportadora
# NF a NF (foram 6.703 de uma vez) inviabiliza o dia. Estes dois lotes existem
# para resolver o aviso do Dashboard sem trocar de tela.

class CarrierUpdateItem(BaseModel):
    order_id: int
    carrier: str


class BatchCarrierRequest(BaseModel):
    updates: List[CarrierUpdateItem] = []


class BatchCarrierResult(BaseModel):
    updated: int = 0             # transportadoras gravadas
    stock_applied: int = 0       # dessas, quantas NFs baixaram estoque agora
    still_pending: int = 0       # continuam presas — faltava também SKU sem produto
    negatives: List[NegativeStockInfo] = []


class SkuResolutionItem(BaseModel):
    """
    Uma decisão sobre um SKU sem produto cadastrado.

    action="create" -> cria o produto com o SKU que veio na NF (usa `name`).
    action="link"   -> este SKU na verdade é o produto `target_product_id`;
                       os itens das NFs PENDENTES são reescritos para o SKU
                       dele. Se o produto estiver inativo, é reativado — senão
                       a NF continuaria presa. Ver relink_sku_in_pending_orders.
    """
    seller_id: int
    sku: str
    action: str                              # "create" | "link"
    name: Optional[str] = None               # create
    barcode_seller: Optional[str] = None     # create
    target_product_id: Optional[int] = None  # link


class BatchSkuRequest(BaseModel):
    resolutions: List[SkuResolutionItem] = []


class BatchSkuResult(BaseModel):
    created: int = 0
    linked: int = 0
    reactivated: int = 0
    orders_relinked: int = 0
    stock_applied: int = 0
    negatives: List[NegativeStockInfo] = []


class ImportResult(BaseModel):
    """Resultado completo de uma importação (equivale ao retorno de import_excel_orders)."""
    success: bool = False
    message: str = ""
    session_id: Optional[int] = None
    session_date: Optional[str] = None
    total_rows: int = 0
    orders_imported: int = 0
    orders_with_kits: int = 0
    errors: List[str] = []
    warnings: List[str] = []
    requires_confirmation: bool = False
    duplicates: List[DuplicateOrderInfo] = []
    inactive_sellers: List[InactiveSellerInfo] = []
    unmatched_sellers: List[UnmatchedSellerInfo] = []
    missing_carrier_orders: List[MissingCarrierOrderInfo] = []
    missing_sku_lines: List[MissingSkuLineInfo] = []
    stock: Optional[StockApplyReport] = None


class ImportProgressInfo(BaseModel):
    """Progresso de um import em andamento — lido do contador em memória
    (services/import_progress.py), nunca do banco."""
    found: bool = False
    processed: int = 0
    total: int = 0
    done: bool = False
    success: Optional[bool] = None


# ============================================================
# CRM COMERCIAL (23/09/2026)
# Listas fechadas (etapa, origem, tipo de ação, motivo) são validadas no router
# contra services/crm_calc.py. Nenhum campo tem o mesmo nome de um tipo importado.
# ============================================================

class CrmLeadIn(BaseModel):
    company: str
    contact_name: str = ""
    role_title: str = ""
    email: str = ""
    phone: str = ""
    origin: str = ""
    owner_id: Optional[int] = None
    first_contact_date: Optional[date] = None
    second_contact_date: Optional[date] = None
    third_contact_date: Optional[date] = None
    proposal_date: Optional[date] = None
    stage: str = "Novo lead"
    next_action_type: Optional[str] = None
    next_action_date: Optional[date] = None
    loss_reason: Optional[str] = None
    reactivation_date: Optional[date] = None
    notes: str = ""


class CrmStageIn(BaseModel):
    stage: str
    loss_reason: Optional[str] = None
    reactivation_date: Optional[date] = None
    next_action_type: Optional[str] = None
    next_action_date: Optional[date] = None


class CrmInteractionIn(BaseModel):
    occurred_date: date
    occurred_time: Optional[str] = None      # "HH:MM"
    contact_type: str
    channel: str = ""
    owner_id: Optional[int] = None
    summary: str = ""
    effective: bool = True
    responded: bool = False
    stage: Optional[str] = None              # etapa depois da interação
    loss_reason: Optional[str] = None        # obrigatório se stage == "Perdido"
    next_action_type: Optional[str] = None
    next_action_date: Optional[date] = None


class CrmSuggestIn(BaseModel):
    lead_id: int
    effective: bool = True
    responded: bool = False
    outcome: Optional[str] = None
    client_date: Optional[date] = None       # data que o cliente pediu (prevalece)
    base_date: Optional[date] = None         # default: hoje


class CrmOriginIn(BaseModel):
    name: str


# ============================================================
# CONTROLE DE VENCIMENTOS (03/11/2026)
# ============================================================
# Cada campo evita de propósito nomes que colidem com tipos importados no topo
# (`date`, `str`) — ver armadilha do CLAUDE.md: Pydantic resolve a anotação
# usando o namespace da própria classe e vira NoneType sem avisar.

class ExpiryLineIn(BaseModel):
    sku: str
    expiry_date_text: str          # texto cru do seller — parse em expiry_calc.parse_expiry_date
    quantity: int
    lot_name: Optional[str] = None  # opcional (09/11/2026) — vazio = "Sem lote"


class ExpiryLineEditIn(BaseModel):
    expiry_date_text: Optional[str] = None   # omitido = não muda a data
    quantity: Optional[int] = None           # omitido = não muda a qty
    lot_name: Optional[str] = None           # omitido = não muda; "" = tira o lote


class ExpiryLineOut(BaseModel):
    id: int
    seller_id: int
    sku: str
    product_name: Optional[str] = None
    expiry_date: date
    lot_name: Optional[str] = None
    qty_inicial: int
    qty_atual: int
    qty_reservada: int             # Σ pedidos de descarte/retirada em "solicitado"
    qty_disponivel: int            # qty_atual - qty_reservada
    state: str                     # a_chegar | ativo
    origin_type: str
    origin_nf_number: Optional[str] = None
    situation: str                 # vencido | aviso | ok
    days_remaining: int
    aviso_dias: int                # override por SKU ou default do seller
    created_at: datetime


class ExpiryBatchItemIn(BaseModel):
    """Uma linha de vencimento proposta dentro de um lote (agendamento)."""
    sku: str
    expiry_date_text: str
    quantity: int
    lot_name: Optional[str] = None


class ExpiryBatchValidateIn(BaseModel):
    """
    Valida uma proposta de vencimentos por NF x SKU contra a quantidade do XML.
    O servidor NUNCA grava aqui — devolve só o diagnóstico. A gravação
    acontece no agendamento (Fase 2).
    """
    inbound_nf_id: int
    items: List[ExpiryBatchItemIn] = []


class ExpiryBatchValidateOut(BaseModel):
    ok: bool
    errors: List[str] = []
    warnings: List[str] = []
    # Soma informada por SKU x soma do XML — útil para a tela.
    totals_by_sku: dict = {}


class ExpiryAlertConfigOut(BaseModel):
    default_days: int
    overrides: List[dict] = []     # [{"sku": "X", "days": 15}, ...]


class ExpiryAlertConfigIn(BaseModel):
    default_days: int


class ExpiryAlertOverrideIn(BaseModel):
    sku: str
    days: Optional[int] = None     # None apaga o override


class ExpiryDisposalIn(BaseModel):
    expiry_line_id: int
    type: str                      # descarte | retirada
    qty: int
    obs: Optional[str] = None


class ExpiryDisposalOut(BaseModel):
    id: int
    seller_id: int
    expiry_line_id: int
    sku: str
    type: str
    qty: int
    obs: Optional[str] = None
    status: str                    # solicitado | atendido | cancelado
    requested_at: datetime
    fulfilled_at: Optional[datetime] = None
    cancelled_at: Optional[datetime] = None
    product_name: Optional[str] = None
    expiry_date: Optional[date] = None
    lot_name: Optional[str] = None


class ExpiryNoticeOut(BaseModel):
    id: int
    type: str                      # vencido_enviado | disposal
    seller_id: int
    seller_name: Optional[str] = None
    sku: Optional[str] = None
    product_name: Optional[str] = None
    expiry_date: Optional[date] = None
    order_id: Optional[int] = None
    nf_number: Optional[str] = None
    disposal_id: Optional[int] = None
    disposal_type: Optional[str] = None
    disposal_qty: Optional[int] = None
    lot_name: Optional[str] = None
    payload: Optional[str] = None
    created_at: datetime


class ExpiryLoginModalOut(BaseModel):
    show: bool
    counts: dict = {}              # {"vencidos": n, "aviso": n}
    top: List[ExpiryLineOut] = []
