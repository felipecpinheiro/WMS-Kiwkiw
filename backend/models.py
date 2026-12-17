"""
WMS Kiwkiw - Modelos do Banco de Dados
Todos os modelos SQLAlchemy do sistema.
"""

from sqlalchemy import (
    Column, Integer, String, Float, Boolean, DateTime, Text, LargeBinary,
    ForeignKey, Enum, Date, UniqueConstraint, Index, Table, Numeric
)
from sqlalchemy import event
from sqlalchemy.orm import relationship, deferred
from sqlalchemy.sql import func
import enum

from .database import Base
from .timezone_utils import now_brasilia


# ============================================================
# ENUMS
# ============================================================

class UserRole(str, enum.Enum):
    ADMIN    = "admin"      # Administrador: acesso total, único que importa pedidos
    MANAGER  = "manager"    # Gerente: vê/edita somente seu grupo de sellers
    OPERATOR = "operator"   # Operador: bipagem dos sellers que atende
    CLIENT   = "client"     # Cliente (seller): portal somente leitura

class OrderStatus(str, enum.Enum):
    PENDING = "pending"          # Importado, aguardando validação
    VALIDATED = "validated"      # Checagens OK
    SEPARATING = "separating"    # Relatório gerado, aguardando separação
    SCANNING = "scanning"        # Em processo de bipagem
    COMPLETED = "completed"      # Todos pedidos bipados
    INTERRUPTED = "interrupted"  # Pedido interrompido pelo operador
    CANCELLED = "cancelled"      # Cancelado
    INACTIVE = "inactive"        # Inativado pelo admin (NF individual) — reversível

class MovementType(str, enum.Enum):
    IN = "Entrada"
    OUT = "Saída"

class SupplyRuleType(str, enum.Enum):
    PER_ORDER = "PER_ORDER"            # todo pedido de saída consome `quantity`
    SKU_OCCURRENCE = "SKU_OCCURRENCE"  # pedido contém o SKU -> consome `quantity` (não importa a qtd do SKU)
    SKU_QUANTITY = "SKU_QUANTITY"      # consumo = qtd do SKU enviada x `quantity`
    BOX_OCCURRENCE = "BOX_OCCURRENCE"  # pedido saiu com `box_key` -> consome `quantity` (qualquer caixa canônica, 23/09/2026)
    SUPPLY_OCCURRENCE = "SUPPLY_OCCURRENCE"  # cada unidade consumida do insumo `source_supply_id` -> consome `quantity` (23/09/2026, permite encadeamento)

class FileType(str, enum.Enum):
    IMPORT = "entrada"
    EXPORT = "saida"


# ============================================================
# TABELAS DE ASSOCIAÇÃO
# ============================================================

# Associação muitos-para-muitos: usuário ↔ sellers que atende.
# Usada por operadores (sellers que bipam) e gerentes (grupo de sellers).
# Clientes (role=client) usam apenas o FK seller_id (portal single-seller).
user_sellers = Table(
    "user_sellers",
    Base.metadata,
    Column("user_id",   Integer, ForeignKey("users.id",   ondelete="CASCADE"), primary_key=True),
    Column("seller_id", Integer, ForeignKey("sellers.id", ondelete="CASCADE"), primary_key=True),
)


# ============================================================
# UNIDADES E USUÁRIOS
# ============================================================

class Unit(Base):
    """Unidade/armazém físico da Kiwkiw."""
    __tablename__ = "units"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(100), nullable=False)               # Ex: "Unidade 1 - SP"
    code = Column(String(20), nullable=True)                 # Código curto, ex: "UN1"
    location = Column(String(200))                           # Endereço completo (legado)
    city = Column(String(100), nullable=True)                # Cidade
    state = Column(String(2), nullable=True)                 # UF (ex: SP, RJ)
    responsible = Column(String(100))                        # Responsável
    phone = Column(String(30), nullable=True)                # Telefone
    active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=now_brasilia)

    # Relacionamentos
    users = relationship("User", back_populates="unit")
    picking_sessions = relationship("PickingSession", back_populates="unit")
    sellers = relationship("Seller", back_populates="unit", foreign_keys="Seller.unit_id")


class User(Base):
    """Usuários do sistema (admin, master, operadores, sellers)."""
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(100), nullable=False)
    email = Column(String(150), unique=True, nullable=False, index=True)
    password_hash = Column(String(200), nullable=False)
    role = Column(Enum(UserRole), nullable=False, default=UserRole.OPERATOR)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)   # Nulo para admin/seller
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=True) # Para role=seller
    active = Column(Boolean, default=True)
    force_password_change = Column(Boolean, default=False)
    # Como manager/operator enxergam sellers: 'sellers' = lista manual (user_sellers),
    # 'unit' = todos os sellers ativos da unidade do usuário (acompanha mudanças sozinho).
    seller_scope = Column(String(10), default="sellers", nullable=False, server_default="sellers")
    created_at = Column(DateTime, default=now_brasilia)
    last_login = Column(DateTime, nullable=True)

    # Relacionamentos
    unit   = relationship("Unit",   back_populates="users")
    seller = relationship("Seller", back_populates="users", foreign_keys=[seller_id])

    # Sellers atendidos por este usuário (manager/operator — many-to-many)
    # Para client: use seller_id (FK simples) + portal single-seller
    sellers = relationship("Seller", secondary="user_sellers", lazy="select")

    scanning_logs = relationship("ScanningLog", back_populates="operator")
    audit_logs    = relationship("AuditLog",    back_populates="user")


# ============================================================
# SELLERS E PRODUTOS
# ============================================================

class Seller(Base):
    """Sellers/clientes atendidos pela Kiwkiw."""
    __tablename__ = "sellers"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(200), nullable=False)           # Razão social
    trade_name = Column(String(100), nullable=False)     # Apelido (ex: LORM, QOLOR)
    cnpj = Column(String(20), unique=True, nullable=True)
    email = Column(String(150), nullable=True)
    active = Column(Boolean, default=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)

    # Campos comerciais / cobrança
    caixa_b2b = Column(Float, nullable=True)
    manuseio_b2b = Column(Float, nullable=True)
    qtd_franquia_b2b = Column(Integer, nullable=True)
    valor_adicional_b2b = Column(Float, nullable=True)
    num_min_pedidos = Column(Integer, nullable=True)
    preco_unitario = Column(Float, nullable=True)
    caixa_inclusa = Column(Boolean, default=False)
    seguro_incluso = Column(Boolean, default=False)
    armazenagem_incluso = Column(Boolean, default=False)
    valor_segurado = Column(Float, nullable=True)
    franquia = Column(Float, nullable=True)
    preco_adicional = Column(Float, nullable=True)
    caixa1 = Column(String(50), nullable=True)
    caixa2 = Column(String(50), nullable=True)
    caixa3 = Column(String(50), nullable=True)
    caixa4 = Column(String(50), nullable=True)
    caixa5 = Column(String(50), nullable=True)
    caixa6 = Column(String(50), nullable=True)
    caixa7 = Column(String(50), nullable=True)
    caixa8 = Column(String(50), nullable=True)
    manuseio = Column(Float, nullable=True)
    caixa_prop = Column(Boolean, default=False)
    mes_reajuste = Column(Integer, nullable=True)  # 1-12
    unit_name = Column(String(100), nullable=True)  # UNIDADE
    contact_name = Column(String(150), nullable=True)
    contact_phone = Column(String(50), nullable=True)
    contact_email = Column(String(150), nullable=True)   # adicionado via migrate_sellers_v2
    code = Column(String(50), nullable=True)             # código / trade name curto
    # Outros apelidos/strings do seller usados para match automático na importação.
    # Formato: strings separadas por ponto-e-vírgula, ex: "MERU SERVICOS EMPRESARIAIS;EDITORA LTDA"
    other_aliases = Column(Text, nullable=True)
    # Caixa padrão no Scanner (05/11/2026): uma das CANONICAL_BOXES. Vazio = sem
    # padrão (o operador escolhe, como sempre foi). Com valor, a NF de saída
    # nasce com box_used preenchido, como se alguém tivesse clicado nela.
    default_box = Column(String(30), nullable=True)

    # Propriedade auxiliar: Pydantic from_attributes procura `is_active` no modelo
    @property
    def is_active(self):
        return self.active

    @property
    def unit_display_name(self) -> str | None:
        """Nome da unidade via FK — exposto ao Pydantic como campo virtual."""
        try:
            return self.unit.name if self.unit else None
        except Exception:
            return None

    # Relacionamentos
    users = relationship("User", back_populates="seller")
    products = relationship("Product", back_populates="seller")
    kits = relationship("Kit", back_populates="seller")
    box_algorithms = relationship("BoxAlgorithm", back_populates="seller")
    billing_configs = relationship("BillingConfig", back_populates="seller")
    stock_movements = relationship("StockMovement", back_populates="seller")
    picking_sessions = relationship("PickingSession", back_populates="seller")
    unit = relationship("Unit", back_populates="sellers", foreign_keys=[unit_id])


class Product(Base):
    """Cadastro de produtos por seller."""
    __tablename__ = "products"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    sku = Column(String(100), nullable=False)
    name = Column(String(300), nullable=False)
    barcode_seller = Column(String(50), nullable=True)     # Cód barras do seller
    barcode_kiwkiw = Column(String(50), nullable=True)     # Cód barras interno Kiwkiw
    unit_value = Column(Float, default=0.0)                # Valor unitário (legado, tela interna)
    # Valor unitário informado pelo PRÓPRIO seller no Portal (Meu Estoque).
    # NULL = "sem valor"; 0 é um valor válido (brinde). Coluna separada da
    # `unit_value` legada, que vem 0.0 por padrão e é editada nas telas internas.
    seller_unit_value = Column(Numeric(12, 2), nullable=True)
    box_type = Column(String(50), nullable=True)           # Caixa padrão usada
    score    = Column(Integer, default=0, nullable=False)     # Score para algoritmo de caixa
    photo_url = Column(String(300), nullable=True)         # Foto do produto (para bipagem visual)
    is_input = Column(Boolean, default=False)              # É insumo (embalagem)
    active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=now_brasilia)

    # Chave composta: seller + SKU é único
    __table_args__ = (UniqueConstraint("seller_id", "sku", name="uq_seller_sku"),)

    # Relacionamentos
    seller = relationship("Seller", back_populates="products")
    stock_movements = relationship("StockMovement", back_populates="product")
    order_items = relationship("OrderItem", back_populates="product")


class DiscontinuedSku(Base):
    """
    SKU descontinuado por seller (13/09/2026). Some do resumo de estoque
    (interno e Portal do Seller) e bloqueia qualquer movimentação nova nele —
    a movimentação já existente continua intacta na aba Movimentações.
    Reversível: apagar a linha devolve o SKU ao normal.
    """
    __tablename__ = "discontinued_skus"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    sku = Column(String(100), nullable=False)
    discontinued_at = Column(DateTime, default=now_brasilia)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)

    seller = relationship("Seller")
    created_by = relationship("User")

    __table_args__ = (UniqueConstraint("seller_id", "sku", name="uq_discontinued_seller_sku"),)


class UnscannedSkuEvent(Base):
    """
    SKU sem leitura de codigo de barras marcado na interrupcao de SAIDA
    (motivos "Codigo de barras sem leitura" / "Produto sem codigo de barras").
    Alimenta a aba "SKUs nao bipados" do Portal do seller. kind e texto
    (SEM_LEITURA / SEM_CODIGO), sem enum nativo por causa do Postgres.
    closed_order = a regra concluiu a NF (COMPLETED com asterisco no Portal).
    """
    __tablename__ = "unscanned_sku_events"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    sku = Column(String(100), nullable=False)
    kind = Column(String(20), nullable=False)
    qty_expected = Column(Integer, nullable=False, default=0)
    qty_scanned = Column(Integer, nullable=False, default=0)
    qty_unscanned = Column(Integer, nullable=False, default=0)
    operator_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    log_id = Column(Integer, ForeignKey("scanning_logs.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)
    closed_order = Column(Boolean, nullable=False, default=False)

    __table_args__ = (
        UniqueConstraint("order_id", "sku", "kind", name="uq_unscanned_order_sku_kind"),
        Index("ix_unscanned_seller_created", "seller_id", "created_at"),
    )


class Kit(Base):
    """Kits: combinações de SKUs que aparecem como um único produto no ERP."""
    __tablename__ = "kits"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    kit_sku = Column(String(100), nullable=False)          # SKU do kit no ERP
    kit_name = Column(String(300), nullable=False)
    active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=now_brasilia)

    __table_args__ = (UniqueConstraint("seller_id", "kit_sku", name="uq_seller_kit_sku"),)

    seller = relationship("Seller", back_populates="kits")
    items = relationship("KitItem", back_populates="kit", cascade="all, delete-orphan")


class KitItem(Base):
    """Componentes de cada kit (split de kits em SKUs reais)."""
    __tablename__ = "kit_items"

    id = Column(Integer, primary_key=True, index=True)
    kit_id = Column(Integer, ForeignKey("kits.id"), nullable=False)
    component_sku = Column(String(100), nullable=False)    # SKU do componente real
    component_name = Column(String(300), nullable=True)
    quantity = Column(Integer, default=1, nullable=False)  # Quantidade por kit
    # Vínculo com o cadastro de produtos. NULLABLE de propósito: kit antigo cujo SKU
    # não casa com nenhum produto continua funcionando — component_sku segue sendo a
    # chave que vai para o pedido. Os não vinculados aparecem em /kits/vincular.
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True, index=True)

    kit = relationship("Kit", back_populates="items")
    product = relationship("Product")


class BoxAlgorithm(Base):
    """
    Algoritmo de caixa: matriz (num_produtos x score) → tipo de caixa.
    Reproduz a lógica da aba 'Algoritimo caixas'.
    """
    __tablename__ = "box_algorithms"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    num_products = Column(Integer, nullable=False)          # Linha: número de produtos
    score = Column(Integer, nullable=False)                  # Coluna: score do produto
    box_type = Column(String(50), nullable=False)            # Caixa resultante (c1, c2, etc.)

    __table_args__ = (UniqueConstraint("seller_id", "num_products", "score", name="uq_box_rule"),)

    seller = relationship("Seller", back_populates="box_algorithms")


# ============================================================
# PEDIDOS
# ============================================================

class Order(Base):
    """
    Pedidos importados do processo de captura dos ERPs.
    Reproduz a aba '1. excel' do importador.
    """
    __tablename__ = "orders"

    id = Column(Integer, primary_key=True, index=True)
    erp_code = Column(String(50), nullable=True)            # cód erp
    nf_number = Column(String(20), nullable=False)          # # NF
    customer_name = Column(String(300), nullable=False)     # cliente
    order_date = Column(Date, nullable=False)               # data
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    carrier  = Column(String(100), nullable=True)           # transportadora
    box_used = Column(String(50), nullable=True)              # Caixa utilizada (calculada ou ajustada pelo operador)
    status = Column(Enum(OrderStatus), default=OrderStatus.PENDING)
    expedition_date = Column(Date, nullable=True)           # data expedicao
    nature = Column(String(200), nullable=True)             # natureza da operação
    danfe_key = Column(String(100), nullable=True, index=True)  # chave danfe (44 dígitos)
    nf_key = Column(String(150), nullable=True)              # chave = NF+seller
    file_type = Column(Enum(FileType), default=FileType.EXPORT)  # entrada ou saída
    for_billing = Column(Boolean, default=True)             # considerar para faturamento
    imported_at = Column(DateTime, default=now_brasilia)
    session_id = Column(Integer, ForeignKey("picking_sessions.id"), nullable=True)
    reactivated_at = Column(DateTime, nullable=True)         # marca o "corte de ciclo" ao reativar NF inativada — bipagem/estoque anteriores a esta data não contam mais
    stock_applied_at = Column(DateTime, nullable=True)       # quando esta NF baixou estoque (06/08/2026: a baixa passou a ser no import, não na bipagem). Vazio = ainda não baixou
    inbound_appointment_id = Column(Integer, ForeignKey("inbound_appointments.id"), nullable=True, index=True)  # Agendamento de Inbound (23/10/2026): NF de entrada criada pelo seller. Nulo = NF comum
    # Hora Bipagem (17/12/2026): quando a NF de SAÍDA virou Concluído ou
    # Interrompido, em Brasília. Gravada SOZINHA pelo listener `_stamp_completed_at`
    # (fim do arquivo), qualquer que seja o caminho. Fica a da última mudança;
    # voltar a ficar em aberto NÃO apaga. Vazio = nunca concluiu desde o deploy.
    completed_at = Column(DateTime, nullable=True)

    # Relacionamentos
    seller = relationship("Seller")
    unit = relationship("Unit")
    items = relationship("OrderItem", back_populates="order", cascade="all, delete-orphan")
    session = relationship("PickingSession", back_populates="orders")
    scanning_logs = relationship("ScanningLog", back_populates="order")
    # Várias caixas por NF (02/12/2026). Lista vazia = NF antiga/sem caixa: vale
    # só `box_used` (ver services/order_boxes.py). Com linhas, `box_used` é
    # sempre a 1ª caixa — por isso o que já lia `box_used` continua funcionando.
    boxes = relationship("OrderBox", cascade="all, delete-orphan",
                         order_by="OrderBox.position, OrderBox.id")

    __table_args__ = (
        Index("ix_orders_nf_seller", "nf_number", "seller_id"),
        Index("ix_orders_status", "status"),
        Index("ix_orders_date", "order_date"),
    )


class OrderBox(Base):
    """Uma caixa usada na NF (02/12/2026). A mesma caixa pode repetir (2× caixa 3)."""
    __tablename__ = "order_boxes"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False, index=True)
    box_key = Column(String(50), nullable=False)
    position = Column(Integer, nullable=False, default=0)
    added_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    added_at = Column(DateTime, default=now_brasilia)


class OrderItem(Base):
    """Itens de cada pedido (SKUs)."""
    __tablename__ = "order_items"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True)  # pode não existir no cadastro
    sku = Column(String(100), nullable=False)
    product_name = Column(String(300), nullable=False)
    quantity = Column(Integer, nullable=False, default=1)
    is_kit_component = Column(Boolean, default=False)       # Item resultante do split de kit
    original_kit_sku = Column(String(100), nullable=True)   # SKU original do kit (antes do split)

    order = relationship("Order", back_populates="items")
    product = relationship("Product", back_populates="order_items")


# ============================================================
# SESSÕES DE SEPARAÇÃO / BIPAGEM
# ============================================================

class PickingSession(Base):
    """
    Sessão de separação do dia.
    Agrupa os pedidos de uma rotina (importação diária).
    """
    __tablename__ = "picking_sessions"

    id = Column(Integer, primary_key=True, index=True)
    session_date = Column(Date, nullable=False)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=False)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=True)   # Nulo = todos os sellers
    status = Column(Enum(OrderStatus), default=OrderStatus.PENDING)
    total_orders = Column(Integer, default=0)
    completed_orders = Column(Integer, default=0)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)
    completed_at = Column(DateTime, nullable=True)

    # Configuração do arquivo (nível de sessão — aplica-se a todos os pedidos do upload)
    file_type = Column(Enum(FileType), default=FileType.EXPORT, nullable=False)   # Entrada ou Saída
    for_billing = Column(Boolean, default=True, nullable=False)                    # Considerar para faturamento

    # Flags de validação (Checagens do MENU: P6/P8/P10/P12)
    check_transport = Column(Boolean, default=False)      # Validar expedição e transporte
    check_separation = Column(Boolean, default=False)     # Relatório de separação gerado
    check_planning = Column(Boolean, default=False)       # Relatório de planejamento gerado
    check_stock = Column(Boolean, default=False)          # Estoque atualizado

    # Arquivos gerados
    separation_pdf = Column(String(300), nullable=True)   # Caminho do PDF de separação
    expedition_pdf = Column(String(300), nullable=True)   # Caminho do PDF de expedição
    source_file = Column(String(300), nullable=True)      # Arquivo Excel original

    # Relacionamentos
    unit = relationship("Unit", back_populates="picking_sessions")
    seller = relationship("Seller", back_populates="picking_sessions")
    created_by = relationship("User")
    orders = relationship("Order", back_populates="session")
    scanning_logs = relationship("ScanningLog", back_populates="session")

    @property
    def all_checks_ok(self) -> bool:
        return self.check_transport and self.check_separation and self.check_planning


class ScanningLog(Base):
    """
    Trilha de auditoria completa da bipagem.
    Registra cada scan com horário exato, operador e detalhe.
    """
    __tablename__ = "scanning_logs"

    id = Column(Integer, primary_key=True, index=True)
    session_id = Column(Integer, ForeignKey("picking_sessions.id"), nullable=False)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    sku = Column(String(100), nullable=False)
    barcode_scanned = Column(String(100), nullable=False)   # O que foi lido pelo scanner
    quantity = Column(Integer, default=1)
    operator_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    timestamp = Column(DateTime, default=now_brasilia)        # Horário exato do scan
    is_interrupted = Column(Boolean, default=False)         # Pedido foi interrompido
    error_message = Column(String(2000), nullable=True)     # Erro se houver / motivo da interrupção (500→2000 em 16/10/2026)
    is_error = Column(Boolean, default=False)               # Scan com erro

    # Relacionamentos
    session = relationship("PickingSession", back_populates="scanning_logs")
    order = relationship("Order", back_populates="scanning_logs")
    operator = relationship("User", back_populates="scanning_logs")


# ============================================================
# ESTOQUE
# ============================================================

class StockMovement(Base):
    """
    Movimentações de estoque (entradas e saídas).
    Reproduz a aba 'DETALHADO' das planilhas de estoque.
    """
    __tablename__ = "stock_movements"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True)
    sku = Column(String(100), nullable=False)
    product_name = Column(String(300), nullable=True)
    movement_date = Column(Date, nullable=False)
    movement_type = Column(Enum(MovementType), nullable=False)
    quantity = Column(Integer, nullable=False)
    adjusted_quantity = Column(Integer, nullable=True)      # Quantidade após ajuste manual
    nf_number = Column(String(20), nullable=True)
    nf_date = Column(Date, nullable=True)                   # Data da NF emitida pelo seller
    nature = Column(String(200), nullable=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=True)
    session_id = Column(Integer, ForeignKey("picking_sessions.id"), nullable=True)
    observation = Column(Text, nullable=True)
    operator_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)
    # Localização no armazém
    floor = Column(String(20), nullable=True)               # Andar
    zone = Column(String(20), nullable=True)                # Zona
    block = Column(String(20), nullable=True)               # Bloco
    position = Column(String(20), nullable=True)            # Posição

    seller = relationship("Seller", back_populates="stock_movements")
    product = relationship("Product", back_populates="stock_movements")


class StockPosition(Base):
    """
    Posição atual do estoque por seller+SKU.
    Calculada a partir dos movimentos (desnormalizada para performance).
    """
    __tablename__ = "stock_positions"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True)
    sku = Column(String(100), nullable=False)
    product_name = Column(String(300), nullable=True)
    initial_stock = Column(Integer, default=0)
    total_in = Column(Integer, default=0)
    total_out = Column(Integer, default=0)
    current_stock = Column(Integer, default=0)           # initial + in - out
    unit_value = Column(Float, default=0.0)
    level = Column(String(20), nullable=True)            # ALTO / MÉDIO / BAIXO
    supply_type = Column(String(50), nullable=True)      # Insumo: CAIXA, CARD, etc.
    updated_at = Column(DateTime, default=now_brasilia)

    __table_args__ = (UniqueConstraint("seller_id", "sku", name="uq_stock_seller_sku"),)


# ============================================================
# FATURAMENTO
# ============================================================

class BillingConfig(Base):
    """
    Configurações de cobrança por seller.
    Reproduz a aba 'Cadastro Cobrança'.
    """
    __tablename__ = "billing_configs"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    config_key = Column(String(100), nullable=False)         # Ex: "Preço Unitário"
    config_value = Column(String(200), nullable=True)
    valid_from = Column(Date, nullable=True)
    valid_to = Column(Date, nullable=True)

    __table_args__ = (UniqueConstraint("seller_id", "config_key", name="uq_billing_config"),)

    seller = relationship("Seller", back_populates="billing_configs")


# ============================================================
# FATURAMENTO REESCRITO (31/08/2026)
# ============================================================
# Modelo próprio do faturamento novo. `billing_configs` acima e as colunas
# comerciais de `Seller` ficam INTACTAS e SEM USO por este módulo (decisão do
# dono do sistema — permite rollback sem perder o cadastro antigo).
# Regras de cálculo: backend/services/billing_calc.py.

class BillingAccessCode(Base):
    """
    Acesso protegido ao Financeiro (02/09/2026) — código de 6 dígitos por e-mail,
    válido 10 min pra digitar, liberando 4h de acesso por usuário.

    Uma linha por código pedido (`code_hash`) OU por acesso concedido via código-mestre
    (`code_hash=NULL`, `via_master=True`, já nasce com `consumed_at` preenchido — o
    mestre não passa pelo fluxo de pedido/e-mail, mas o sucesso grava a concessão aqui,
    que é o que `require_billing_access` e `/status` consultam).

    Rate-limit (1/min, 5/h) e o contador de 5 erros seguidos NÃO têm coluna própria:
    são derivados de `AuditLog` (entity_type="AcessoFinanceiro"), que já registra cada
    pedido/acerto/erro/bloqueio — ver `backend/routers/billing_access.py`.
    """
    __tablename__ = "billing_access_codes"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    code_hash = Column(String(64), nullable=True, index=True)   # SHA-256 hex do código de 6 dígitos
    created_at = Column(DateTime, default=now_brasilia, nullable=False)
    expires_at = Column(DateTime, nullable=False)                # created_at + 10 min (prazo pra digitar)
    consumed_at = Column(DateTime, nullable=True)                # quando o código foi aceito
    access_expires_at = Column(DateTime, nullable=True)          # consumed_at + 4h (janela liberada)
    via_master = Column(Boolean, default=False, nullable=False)

    user = relationship("User")


class BillingSellerParams(Base):
    """Parâmetros default de faturamento por seller (uma linha por seller)."""
    __tablename__ = "billing_seller_params"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)

    # Metadado (09/09/2026): mês em que o cliente entrou na Kiwkiw ('YYYY-MM').
    # NÃO entra no cálculo nem no snapshot do fechamento — serve só para o aviso
    # de reajuste na tela de Faturamento quando o mês bate com o aniversário.
    inicio_contrato = Column(String(7), default="", nullable=False)

    preco_unitario = Column(Float, default=0.0, nullable=False)       # preço unitário / manuseio B2C
    min_pedidos = Column(Integer, default=0, nullable=False)          # nº mínimo de pedidos B2C
    # Mínimo do plano (01/10/2026): até `min_pedidos` NFs B2C cobra este valor fixo (+ adicionais).
    # 0 = sem mínimo em R$ (comportamento anterior).
    valor_minimo_b2c = Column(Float, default=0.0, nullable=False)
    # Recebimentos de carga (Agendamento de Inbound, 23/10/2026): 1 por agendamento
    # recebido no mes. Cobra `valor_recebimento` por recebimento ACIMA de `franquia_recebimentos`.
    # 0 e 0 = sem cobranca.
    franquia_recebimentos = Column(Integer, default=0, nullable=False)
    valor_recebimento = Column(Float, default=0.0, nullable=False)
    # SKUs com saldo (30/11/2026): cobra `valor_sku_adicional` por SKU com saldo != 0 e
    # nao descontinuado ACIMA de `franquia_skus`. 0 e 0 = sem cobranca.
    franquia_skus = Column(Integer, default=0, nullable=False)
    valor_sku_adicional = Column(Float, default=0.0, nullable=False)
    manuseio_b2b = Column(Float, default=0.0, nullable=False)
    valor_caixa_b2b = Column(Float, default=0.0, nullable=False)
    adic_produto_b2b = Column(Float, default=0.0, nullable=False)     # adicional por produto acima da franquia, na NF B2B
    franquia_produtos_b2b = Column(Integer, default=15, nullable=False)  # nº de produtos grátis antes do adicional
    limite_itens_b2b = Column(Integer, default=0, nullable=False)     # 0 = nunca classifica B2B sozinho
    tipos_caixa_inclusos = Column(String(200), default="", nullable=False)  # grupo A, ex. "1,2"
    cota_caixas_mes = Column(Integer, default=0, nullable=False)      # cota B
    franquia_m3 = Column(Float, default=0.0, nullable=False)
    preco_m3 = Column(Float, default=0.0, nullable=False)
    seguro_incluso = Column(Boolean, default=False, nullable=False)
    aliquota_seguro = Column(Float, default=0.30, nullable=False)     # em %, ex. 0.30 = 0,30%
    armazenagem_inclusa = Column(Boolean, default=False, nullable=False)  # só informativo
    # Cobrança por faixa de pedidos B2C (09/09/2026). Opcional, por seller.
    # Ligado -> ignora preco_unitario/min_pedidos e usa a tabela de faixas.
    # faixas_pedidos = JSON: [{"de":100,"ate":200,"preco":30.0}, ...] (contíguas).
    usar_faixas_pedidos = Column(Boolean, default=False, nullable=False)
    faixas_pedidos = Column(Text, default="", nullable=False)
    # Unificação de 01/09/2026: valor segurado e cubagem passaram a ser do seller
    # (um valor só, sem override por mês). Continuam sendo congelados no snapshot
    # do fechamento como os demais parâmetros.
    valor_segurado = Column(Float, default=0.0, nullable=False)
    cubagem_m3 = Column(Float, default=0.0, nullable=False)

    __table_args__ = (UniqueConstraint("seller_id", name="uq_billing_seller_params"),)

    seller = relationship("Seller")


class BillingBoxPrice(Base):
    """Tabela GLOBAL de adicional por tipo de caixa (vale para todos os sellers)."""
    __tablename__ = "billing_box_prices"

    id = Column(Integer, primary_key=True, index=True)
    box_key = Column(String(30), nullable=False)      # '1'..'8', 'Própria P/M/G/GG', 'Próprio Saco de Embarque'
    price = Column(Float, nullable=True)              # NULL = sem adicional

    __table_args__ = (UniqueConstraint("box_key", name="uq_billing_box_key"),)


class BillingSellerBoxPrice(Base):
    """Adicional por caixa POR SELLER. Sobrepõe a tabela global onde houver linha;
    onde não houver, o cálculo usa o valor global."""
    __tablename__ = "billing_seller_box_prices"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    box_key = Column(String(30), nullable=False)     # chave canônica da caixa
    price = Column(Float, nullable=True)             # NULL = cai no global

    __table_args__ = (UniqueConstraint("seller_id", "box_key", name="uq_billing_seller_box"),)


class SellerOwnBox(Base):
    """Caixa PRÓPRIA por seller (14/12/2026): ligada/desligada e apelido. Sem
    linha = ligada com o nome padrão. Ver services/seller_boxes.py."""
    __tablename__ = "seller_own_boxes"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    box_key = Column(String(30), nullable=False)     # uma das PROPRIO_BOXES
    enabled = Column(Boolean, default=True, nullable=False)
    label = Column(String(40), nullable=True)        # só exibição; NULL = nome padrão

    __table_args__ = (UniqueConstraint("seller_id", "box_key", name="uq_seller_own_box"),)


class BillingMonthlyClosing(Base):
    """Fechamento de faturamento por (seller x mês 'YYYY-MM')."""
    __tablename__ = "billing_monthly_closings"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    ref_month = Column(String(7), nullable=False)     # 'YYYY-MM'
    status = Column(String(10), default="open", nullable=False)   # 'open' | 'closed'

    # Snapshot dos parâmetros do seller no mês (cópia de BillingSellerParams)
    preco_unitario = Column(Float, default=0.0, nullable=False)
    min_pedidos = Column(Integer, default=0, nullable=False)
    valor_minimo_b2c = Column(Float, default=0.0, nullable=False)
    # Recebimentos de carga (Agendamento de Inbound, 23/10/2026): 1 por agendamento
    # recebido no mes. Cobra `valor_recebimento` por recebimento ACIMA de `franquia_recebimentos`.
    # 0 e 0 = sem cobranca.
    franquia_recebimentos = Column(Integer, default=0, nullable=False)
    valor_recebimento = Column(Float, default=0.0, nullable=False)
    # SKUs com saldo (30/11/2026): cobra `valor_sku_adicional` por SKU com saldo != 0 e
    # nao descontinuado ACIMA de `franquia_skus`. 0 e 0 = sem cobranca.
    franquia_skus = Column(Integer, default=0, nullable=False)
    valor_sku_adicional = Column(Float, default=0.0, nullable=False)
    manuseio_b2b = Column(Float, default=0.0, nullable=False)
    valor_caixa_b2b = Column(Float, default=0.0, nullable=False)
    adic_produto_b2b = Column(Float, default=0.0, nullable=False)
    franquia_produtos_b2b = Column(Integer, default=15, nullable=False)
    limite_itens_b2b = Column(Integer, default=0, nullable=False)
    tipos_caixa_inclusos = Column(String(200), default="", nullable=False)
    cota_caixas_mes = Column(Integer, default=0, nullable=False)
    franquia_m3 = Column(Float, default=0.0, nullable=False)
    preco_m3 = Column(Float, default=0.0, nullable=False)
    seguro_incluso = Column(Boolean, default=False, nullable=False)
    aliquota_seguro = Column(Float, default=0.30, nullable=False)
    armazenagem_inclusa = Column(Boolean, default=False, nullable=False)
    # Cobrança por faixa de pedidos B2C (09/09/2026) — congelada no fechamento.
    usar_faixas_pedidos = Column(Boolean, default=False, nullable=False)
    faixas_pedidos = Column(Text, default="", nullable=False)

    # Dados do mês
    cubagem_m3 = Column(Float, default=0.0, nullable=False)
    valor_segurado = Column(Float, default=0.0, nullable=False)

    closed_at = Column(DateTime, nullable=True)
    closed_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)

    # Cache dos totais da fatura (preenchido ao fechar)
    t_b2c_min = Column(Float, nullable=True)
    t_b2b_min = Column(Float, nullable=True)
    t_seguro = Column(Float, nullable=True)
    t_armazenagem = Column(Float, nullable=True)
    t_avulsos = Column(Float, nullable=True)
    t_subtotal_b2c = Column(Float, nullable=True)
    t_subtotal_b2b = Column(Float, nullable=True)
    t_total_geral = Column(Float, nullable=True)
    # Recebimentos de carga (23/10/2026): contagem, adicional e lista congelados ao fechar.
    # Nulo em meses fechados antes desta data = sem recebimentos cobrados.
    n_recebimentos = Column(Integer, nullable=True)
    t_recebimentos = Column(Float, nullable=True)
    recebimentos_json = Column(Text, nullable=True)
    # SKUs com saldo (30/11/2026): quantidade e adicional congelados ao fechar.
    # Nulo = fechamento sem essa cobranca (anterior a regra ou mes antes de 11/2026).
    n_skus = Column(Integer, nullable=True)
    t_skus = Column(Float, nullable=True)

    __table_args__ = (
        UniqueConstraint("seller_id", "ref_month", name="uq_billing_closing_seller_month"),
    )

    seller = relationship("Seller")
    nf_overrides = relationship("BillingClosingNF", back_populates="closing",
                                cascade="all, delete-orphan")
    adjustments = relationship("BillingClosingAdjustment", back_populates="closing",
                               cascade="all, delete-orphan")
    lines = relationship("BillingClosingLine", back_populates="closing",
                         cascade="all, delete-orphan")


class BillingClosingNF(Base):
    """Override por NF dentro de um fechamento (troca de canal, adicional B2B, obs)."""
    __tablename__ = "billing_closing_nfs"

    id = Column(Integer, primary_key=True, index=True)
    closing_id = Column(Integer, ForeignKey("billing_monthly_closings.id"), nullable=False)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False)
    channel_override = Column(String(3), nullable=True)   # 'b2c' | 'b2b' | NULL
    b2b_adicional = Column(Float, nullable=True)
    note = Column(String(300), nullable=True)

    __table_args__ = (
        UniqueConstraint("closing_id", "order_id", name="uq_billing_closing_nf"),
    )

    closing = relationship("BillingMonthlyClosing", back_populates="nf_overrides")


class BillingClosingAdjustment(Base):
    """Linha avulsa de um fechamento (motoboy, retrabalho, ressarcimento, frete...)."""
    __tablename__ = "billing_closing_adjustments"

    id = Column(Integer, primary_key=True, index=True)
    closing_id = Column(Integer, ForeignKey("billing_monthly_closings.id"), nullable=False)
    descricao = Column(String(300), default="", nullable=False)
    obs = Column(String(300), default="", nullable=False)
    sign = Column(Integer, default=1, nullable=False)     # +1 | -1
    valor = Column(Float, default=0.0, nullable=False)
    # Repetir nos meses seguintes (02/10/2026): linha marcada é copiada para o mês
    # seguinte ao salvar/fechar. `repeat_key` identifica a "mesma linha" entre meses
    # (as linhas são recriadas a cada salvamento, então o id não serve) e evita duplicar.
    repetir = Column(Boolean, default=False, nullable=False)
    repeat_key = Column(String(36), nullable=True)

    closing = relationship("BillingMonthlyClosing", back_populates="adjustments")


class BillingPayment(Base):
    """Anotação manual do financeiro: o seller pagou a fatura deste mês? (01/10/2026)

    Uma linha por (seller, mês). Fica FORA do cálculo e do snapshot do fechamento —
    não muda nenhum valor. Existe à parte porque o seller pode não ter linha em
    `billing_monthly_closings` (mês "não iniciado"). Ausência de linha = não pago.
    """
    __tablename__ = "billing_payments"
    __table_args__ = (UniqueConstraint("seller_id", "ref_month", name="uq_billing_payment"),)

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False, index=True)
    ref_month = Column(String(7), nullable=False)          # 'YYYY-MM'
    paid = Column(Boolean, default=False, nullable=False)
    paid_at = Column(DateTime, nullable=True)
    paid_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)

    paid_by = relationship("User", foreign_keys=[paid_by_id])


class BillingClosingLine(Base):
    """Snapshot congelado de cada NF ao FECHAR. Descartado ao reabrir."""
    __tablename__ = "billing_closing_lines"

    id = Column(Integer, primary_key=True, index=True)
    closing_id = Column(Integer, ForeignKey("billing_monthly_closings.id"), nullable=False)
    nf_number = Column(String(20), nullable=True)
    order_date = Column(Date, nullable=True)
    imported_at = Column(DateTime, nullable=True)
    channel = Column(String(3), nullable=False)           # 'b2c' | 'b2b'
    box = Column(String(200), nullable=True)   # 02/12/2026: 50 -> 200 (várias caixas: "3, 3, Própria M")
    itens = Column(Integer, nullable=True)                # soma das qtds da NF (congelada)
    adic_caixa = Column(Float, default=0.0, nullable=False)
    manuseio = Column(Float, default=0.0, nullable=False)
    total = Column(Float, default=0.0, nullable=False)
    sem_caixa = Column(Boolean, default=False, nullable=False)
    # Componentes do total congelados à parte (nullable: fechamentos anteriores a
    # esta coluna têm NULL e são derivados dos parâmetros congelados em read_frozen).
    # `manuseio` continua gravado "dobrado" (inclui estes valores) — o `total` não muda.
    valor_caixa_b2b = Column(Float, nullable=True)        # só B2B
    adic_produto = Column(Float, nullable=True)           # só B2B
    adic_manual = Column(Float, nullable=True)            # só B2C (no B2B fica em adic_caixa)

    closing = relationship("BillingMonthlyClosing", back_populates="lines")


# ============================================================
# INSUMOS DO CLIENTE (13/09/2026)
#
# Coisas que o seller manda pra Kiwkiw usar no unboxing/embalagem e que NÃO
# têm código de barras — não dá pra bipar, então não entram em
# stock_movements/stock_positions. Isso aqui é um saldo ESTIMADO
# (entradas - consumo calculado por regra), gerenciado pelo PRÓPRIO seller no
# Portal, sem nenhum vínculo com faturamento ou com o estoque de produto.
# ============================================================

class ClientSupply(Base):
    """Um tipo de insumo cadastrado pelo seller (ex: 'Adesivo Verão')."""
    __tablename__ = "client_supplies"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    name = Column(String(150), nullable=False)
    # Consumo só conta pedidos de saída a partir desta data (passado ou futuro,
    # decisão do dono do sistema em 13/09/2026).
    count_from_date = Column(Date, nullable=False)
    # Travado = uma das 4 caixas próprias (ver PROPRIO_BOXES). Nome e regra
    # nascem fixos e a API recusa alterá-los ou apagar o registro — só as
    # entradas (quantidade/data) ficam editáveis pelo seller.
    locked = Column(Boolean, default=False, nullable=False)
    box_key = Column(String(30), nullable=True)   # só preenchido quando locked=True
    active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=now_brasilia)

    seller = relationship("Seller")
    entries = relationship("ClientSupplyEntry", back_populates="supply", cascade="all, delete-orphan")
    rules = relationship(
        "ClientSupplyRule", back_populates="supply", cascade="all, delete-orphan",
        foreign_keys="ClientSupplyRule.supply_id",
    )

    __table_args__ = (
        UniqueConstraint("seller_id", "box_key", name="uq_client_supply_seller_box"),
    )


class ClientSupplyEntry(Base):
    """Entrada de insumo: 'recebi/enviei N unidades nesta data'."""
    __tablename__ = "client_supply_entries"

    id = Column(Integer, primary_key=True, index=True)
    supply_id = Column(Integer, ForeignKey("client_supplies.id"), nullable=False)
    quantity = Column(Integer, nullable=False)  # pode ser negativo quando is_balance=True (ajuste de Balanço)
    entry_date = Column(Date, nullable=False)
    note = Column(String(300), default="", nullable=False)
    # Ajuste de "Balanço" (23/09/2026): lançamento automático que corrige o
    # saldo pro valor físico informado pelo seller, sem mexer nas entradas e
    # no consumo já registrados. Sempre datado de hoje (ver client_supplies.py).
    is_balance = Column(Boolean, default=False, nullable=False)
    active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=now_brasilia)

    supply = relationship("ClientSupply", back_populates="entries")


class ClientSupplyRule(Base):
    """Regra de consumo estimado de um insumo. Um insumo pode ter várias (somam)."""
    __tablename__ = "client_supply_rules"

    id = Column(Integer, primary_key=True, index=True)
    supply_id = Column(Integer, ForeignKey("client_supplies.id"), nullable=False)
    rule_type = Column(Enum(SupplyRuleType), nullable=False)
    sku = Column(String(100), nullable=True)       # SKU_OCCURRENCE / SKU_QUANTITY
    box_key = Column(String(30), nullable=True)    # BOX_OCCURRENCE
    # SUPPLY_OCCURRENCE (23/09/2026): dispara sobre o consumo de OUTRO insumo do
    # mesmo seller (permite encadear). Checado contra ciclo na criação — ver
    # client_supplies.py `_assert_no_supply_cycle`.
    source_supply_id = Column(Integer, ForeignKey("client_supplies.id"), nullable=True)
    quantity = Column(Integer, nullable=False, default=1)
    active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=now_brasilia)

    supply = relationship("ClientSupply", back_populates="rules", foreign_keys=[supply_id])
    source_supply = relationship("ClientSupply", foreign_keys=[source_supply_id])



# ============================================================
# CRM COMERCIAL (23/09/2026)
# Jornada do lead da Kiwkiw, do primeiro contato ao fechamento. Nada aqui toca
# estoque, pedidos ou faturamento. Etapa, origem, tipo de ação e motivo de perda
# são TEXTO (listas fechadas validadas em services/crm_calc.py) — evita enum
# nativo no Postgres, que exigiria migração a cada opção nova.
# ============================================================

class CrmLead(Base):
    __tablename__ = "crm_leads"

    id = Column(Integer, primary_key=True, index=True)
    company = Column(String(150), nullable=False)          # Seller / Empresa
    contact_name = Column(String(150), default="", nullable=False)
    role_title = Column(String(100), default="", nullable=False)
    email = Column(String(150), default="", nullable=False)
    phone = Column(String(50), default="", nullable=False)  # WhatsApp / telefone
    origin = Column(String(80), default="", nullable=False)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    first_contact_date = Column(Date, nullable=True)
    second_contact_date = Column(Date, nullable=True)
    third_contact_date = Column(Date, nullable=True)
    proposal_date = Column(Date, nullable=True)
    stage = Column(String(30), default="Novo lead", nullable=False)
    next_action_type = Column(String(40), nullable=True)
    next_action_date = Column(Date, nullable=True)
    closed_at = Column(Date, nullable=True)
    loss_reason = Column(String(60), nullable=True)
    reactivation_date = Column(Date, nullable=True)
    notes = Column(Text, default="", nullable=False)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia)

    owner = relationship("User", foreign_keys=[owner_id])
    interactions = relationship(
        "CrmInteraction", back_populates="lead",
        order_by="CrmInteraction.occurred_at.desc()",
    )

    __table_args__ = (
        Index("ix_crm_leads_next_action", "next_action_date"),
    )


class CrmInteraction(Base):
    """Histórico cronológico — só cresce, nunca é editado nem apagado."""
    __tablename__ = "crm_interactions"

    id = Column(Integer, primary_key=True, index=True)
    lead_id = Column(Integer, ForeignKey("crm_leads.id"), nullable=False, index=True)
    occurred_at = Column(DateTime, nullable=False)          # data + hora
    contact_type = Column(String(40), nullable=False)
    channel = Column(String(40), default="", nullable=False)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    summary = Column(Text, default="", nullable=False)
    effective = Column(Boolean, default=True, nullable=False)   # conta como contato (1º/2º/3º)
    responded = Column(Boolean, default=False, nullable=False)  # cliente respondeu
    stage_after = Column(String(30), nullable=True)
    next_action_type = Column(String(40), nullable=True)
    next_action_date = Column(Date, nullable=True)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)

    lead = relationship("CrmLead", back_populates="interactions")
    owner = relationship("User", foreign_keys=[owner_id])


class CrmOrigin(Base):
    """Origens de lead criadas pelo usuário (as pré-definidas ficam no código)."""
    __tablename__ = "crm_origins"

    id = Column(Integer, primary_key=True)
    name = Column(String(80), unique=True, nullable=False)


# ============================================================
# AUDITORIA
# ============================================================
class AuditLog(Base):
    """
    Log de auditoria geral do sistema.
    Registra todas as ações importantes.
    """
    __tablename__ = "audit_logs"

    id = Column(Integer, primary_key=True, index=True)
    entity_type = Column(String(50), nullable=False)        # Entidade afetada (Order, Product, etc.)
    entity_id = Column(Integer, nullable=True)
    action = Column(String(50), nullable=False)             # CREATE, UPDATE, DELETE, IMPORT, EXPORT
    detail = Column(Text, nullable=True)                    # JSON com detalhes da ação
    user_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    ip_address = Column(String(50), nullable=True)
    timestamp = Column(DateTime, default=now_brasilia)

    user = relationship("User", back_populates="audit_logs")


# ============================================================
# CONFIGURAÇÕES GERAIS DO SISTEMA
# ============================================================

class AppSetting(Base):
    """
    Armazena configurações globais da aplicação em formato key/value.
    Exemplos: pasta de inbox, pasta processada, intervalo do watcher, etc.
    """
    __tablename__ = "app_settings"

    id = Column(Integer, primary_key=True, index=True)
    key = Column(String(100), unique=True, nullable=False, index=True)
    value = Column(Text, nullable=True)
    description = Column(String(300), nullable=True)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia)
    updated_by = Column(Integer, ForeignKey("users.id"), nullable=True)


# ============================================================
# AGENDAMENTO DE INBOUND (23/10/2026)
# ============================================================
# O seller agenda a chegada de uma carga. Status (texto validado em
# services/inbound_flow.py, sem enum nativo no Postgres):
#   AGENDADO -> RECEBIDO -> EM_CONFERENCIA -> CONFERIDO   (ou CANCELADO)

class InboundAppointment(Base):
    __tablename__ = "inbound_appointments"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False, index=True)
    unit_id = Column(Integer, ForeignKey("units.id"), nullable=True)
    scheduled_date = Column(Date, nullable=False, index=True)
    period = Column(String(10), nullable=False)             # MANHA | TARDE
    status = Column(String(20), nullable=False, default="AGENDADO", index=True)
    volumes = Column(Integer, nullable=True)
    volumes_unknown = Column(Boolean, nullable=False, default=False)
    pallets = Column(Integer, nullable=True)
    pallets_unknown = Column(Boolean, nullable=False, default=False)
    notes = Column(Text, nullable=True)
    # "Seus produtos têm validade?" (25/11/2026): só com isto ligado o seller
    # informa vencimentos/lotes no agendamento. Padrão desligado.
    has_expiry = Column(Boolean, nullable=False, default=False)
    cancel_reason = Column(String(200), nullable=True)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia)
    received_at = Column(DateTime, nullable=True)
    received_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    cancelled_at = Column(DateTime, nullable=True)
    conferred_at = Column(DateTime, nullable=True)
    session_id = Column(Integer, ForeignKey("picking_sessions.id"), nullable=True)  # criada ao virar RECEBIDO

    seller = relationship("Seller")
    nfs = relationship("InboundNf", back_populates="appointment", cascade="all, delete-orphan")


class InboundNf(Base):
    """Uma NF do agendamento. `active=False` = removida pelo seller (Order cancelado)."""
    __tablename__ = "inbound_nfs"

    id = Column(Integer, primary_key=True, index=True)
    appointment_id = Column(Integer, ForeignKey("inbound_appointments.id"), nullable=False, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=True)
    nf_number = Column(String(20), nullable=False)
    danfe_key = Column(String(60), nullable=False, index=True)
    active = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, default=now_brasilia)

    appointment = relationship("InboundAppointment", back_populates="nfs")
    files = relationship("InboundFile", back_populates="nf", cascade="all, delete-orphan")


class InboundFile(Base):
    """Arquivo da NF. Fica no banco (disco do Railway é efêmero). `content` é deferred."""
    __tablename__ = "inbound_files"

    id = Column(Integer, primary_key=True, index=True)
    nf_id = Column(Integer, ForeignKey("inbound_nfs.id"), nullable=False, index=True)
    kind = Column(String(5), nullable=False)                # PDF | XML | XLSX
    filename = Column(String(255), nullable=False)
    content_type = Column(String(100), nullable=True)
    size = Column(Integer, nullable=False, default=0)
    content = deferred(Column(LargeBinary, nullable=False))
    created_at = Column(DateTime, default=now_brasilia)

    nf = relationship("InboundNf", back_populates="files")


# ============================================================
# CONTROLE DE VENCIMENTOS (03/11/2026)
# ============================================================
# Camada INFORMATIVA que mora ao lado do estoque — NUNCA grava em
# stock_movements/stock_positions. O seller cadastra (SKU, data, qtd); o FEFO
# escolhe na baixa de saída; a bipagem só exibe/avisa. Veja o cabeçalho de
# services/expiry_calc.py e a seção dedicada no CLAUDE.md.
#
# Status/tipos: texto validado em código, sem enum nativo no Postgres (padrão
# do CRM, Insumos, Inbound). Tabelas inteiras nascem pelo create_all(); coluna
# nova em tabela existente exigiria migração idempotente em main.py.

class ExpiryLine(Base):
    """
    Uma linha de vencimento = (seller, SKU, data, quantidade). SEM lote.
    `state`:
      * `a_chegar` -> cadastrado em agendamento de inbound ainda não conferido.
                      Não participa do FEFO.
      * `ativo`    -> conta no FEFO e no saldo cadastrado por SKU.
    `qty_inicial` nunca muda após criada (histórico "quanto o seller informou");
    `qty_atual` cai a cada alocação (atômico via UPDATE ... SET x = x - :q) e
    sobe no estorno. Soft-delete via `active=False`.
    """
    __tablename__ = "expiry_lines"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False, index=True)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True)
    sku = Column(String(100), nullable=False)
    expiry_date = Column(Date, nullable=False)
    # Nome do lote (09/11/2026) — opcional, texto livre até 60. Mesmo lote do mesmo
    # SKU tem sempre a mesma data (validado nos endpoints). NULL = "Sem lote".
    lot_name = Column(String(60), nullable=True)
    qty_inicial = Column(Integer, nullable=False)
    qty_atual = Column(Integer, nullable=False)
    state = Column(String(16), nullable=False, default="ativo")   # a_chegar | ativo
    origin_type = Column(String(16), nullable=False, default="portal")  # portal | inbound
    origin_inbound_nf_id = Column(Integer, ForeignKey("inbound_nfs.id"), nullable=True, index=True)
    origin_nf_number = Column(String(20), nullable=True)
    active = Column(Boolean, nullable=False, default=True)
    created_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=now_brasilia, nullable=False)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia, nullable=False)

    seller = relationship("Seller")
    product = relationship("Product")
    allocations = relationship("ExpiryAllocation", back_populates="line")

    __table_args__ = (
        Index("ix_expiry_lines_seller_sku_date", "seller_id", "sku", "expiry_date", "id"),
        Index("ix_expiry_lines_seller_state", "seller_id", "state", "active"),
    )


class ExpiryAllocation(Base):
    """
    Alocação histórica (NF x linha de vencimento). `data_copiada` é a `expiry_date`
    NO MOMENTO da alocação — nunca muda. Edição posterior da linha não desfaz
    o passado (ver Q2 da fase 1). `reversed_at` preenchido = estorno aplicado,
    não conta mais no "quanto saiu desta linha".
    """
    __tablename__ = "expiry_allocations"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=False, index=True)
    order_item_id = Column(Integer, ForeignKey("order_items.id"), nullable=True)
    expiry_line_id = Column(Integer, ForeignKey("expiry_lines.id"), nullable=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False, index=True)
    sku = Column(String(100), nullable=False)
    quantity = Column(Integer, nullable=False)
    data_copiada = Column(Date, nullable=False)
    # Lote da linha NO MOMENTO da alocação (cópia, como data_copiada): o estorno
    # recria a linha com o mesmo lote mesmo que a original tenha sido apagada.
    lot_copiado = Column(String(60), nullable=True)
    vencido_na_alocacao = Column(Boolean, nullable=False, default=False)
    created_at = Column(DateTime, default=now_brasilia, nullable=False)
    reversed_at = Column(DateTime, nullable=True)

    line = relationship("ExpiryLine", back_populates="allocations")


class ExpiryAlertConfig(Base):
    """Configuração de aviso por seller. 1 linha por seller. Default 30 dias."""
    __tablename__ = "expiry_alert_configs"

    seller_id = Column(Integer, ForeignKey("sellers.id"), primary_key=True)
    default_days = Column(Integer, nullable=False, default=30)
    created_at = Column(DateTime, default=now_brasilia, nullable=False)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia, nullable=False)


class ExpiryAlertOverride(Base):
    """Override de dias de aviso por (seller, SKU)."""
    __tablename__ = "expiry_alert_overrides"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False)
    sku = Column(String(100), nullable=False)
    days = Column(Integer, nullable=False)
    created_at = Column(DateTime, default=now_brasilia, nullable=False)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia, nullable=False)

    __table_args__ = (UniqueConstraint("seller_id", "sku", name="uq_expiry_alert_override"),)


class ExpiryDisposal(Base):
    """
    Pedido de descarte ou retirada feito pelo seller sobre uma linha de
    vencimento. `status`: solicitado -> atendido / cancelado. Em `solicitado`
    a quantidade fica RESERVADA (sai do FEFO via `qty_disponivel`). Em `atendido`,
    o servidor decrementa `expiry_lines.qty_atual` atomicamente — nenhum
    stock_movement é gerado (feature é informativa).
    """
    __tablename__ = "expiry_disposals"

    id = Column(Integer, primary_key=True, index=True)
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False, index=True)
    expiry_line_id = Column(Integer, ForeignKey("expiry_lines.id"), nullable=False, index=True)
    sku = Column(String(100), nullable=False)
    type = Column(String(16), nullable=False)       # descarte | retirada
    qty = Column(Integer, nullable=False)
    obs = Column(String(500), nullable=True)
    status = Column(String(16), nullable=False, default="solicitado")  # solicitado | atendido | cancelado
    requested_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    requested_at = Column(DateTime, default=now_brasilia, nullable=False)
    fulfilled_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    fulfilled_at = Column(DateTime, nullable=True)
    cancelled_at = Column(DateTime, nullable=True)

    line = relationship("ExpiryLine")


class ExpiryNotice(Base):
    """
    Aviso para a gerência. Dois tipos:
      * `vencido_enviado` — a bipagem alocou um vencimento vencido (toast disparou).
        Dedupe por (seller, sku, expiry_date) enquanto não resolvido.
      * `disposal`        — pedido de descarte/retirada em `solicitado`. Resolvido
        quando o pedido vira atendido ou cancelado.

    `resolved_at` preenchido = sumiu da faixa para todos.
    Dispensa POR USUÁRIO vive em `expiry_notice_dismissals`.
    """
    __tablename__ = "expiry_notices"

    id = Column(Integer, primary_key=True, index=True)
    type = Column(String(32), nullable=False, index=True)      # vencido_enviado | disposal
    seller_id = Column(Integer, ForeignKey("sellers.id"), nullable=False, index=True)
    sku = Column(String(100), nullable=True)
    expiry_date = Column(Date, nullable=True)
    disposal_id = Column(Integer, ForeignKey("expiry_disposals.id"), nullable=True)
    order_id = Column(Integer, ForeignKey("orders.id"), nullable=True)
    payload = Column(Text, nullable=True)
    created_at = Column(DateTime, default=now_brasilia, nullable=False)
    updated_at = Column(DateTime, default=now_brasilia, onupdate=now_brasilia, nullable=False)
    resolved_at = Column(DateTime, nullable=True)

    disposal = relationship("ExpiryDisposal")

    __table_args__ = (
        Index("ix_expiry_notices_scope", "seller_id", "resolved_at"),
    )


class ExpiryNoticeDismissal(Base):
    """Dispensa de um aviso por um usuário específico — não volta para esse usuário."""
    __tablename__ = "expiry_notice_dismissals"

    id = Column(Integer, primary_key=True, index=True)
    notice_id = Column(Integer, ForeignKey("expiry_notices.id"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    dismissed_at = Column(DateTime, default=now_brasilia, nullable=False)

    __table_args__ = (UniqueConstraint("notice_id", "user_id", name="uq_expiry_notice_dismissal"),)


class ExpiryLoginModalDismissal(Base):
    """
    "Dispensar por hoje" do modal de login do Portal. Chave (user_id, dismissed_date):
    unico por usuário por dia. Amanhã o modal volta.
    """
    __tablename__ = "expiry_login_modal_dismissals"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    dismissed_date = Column(Date, nullable=False)

    __table_args__ = (UniqueConstraint("user_id", "dismissed_date", name="uq_expiry_login_modal_dismissal"),)



# ============================================================
# Hora Bipagem (17/12/2026)
# ============================================================
# Um único ponto grava `orders.completed_at`: toda atribuição de `Order.status`
# para COMPLETED ou INTERRUPTED. Cobre todos os caminhos (último bipe, caixa,
# SKU sem leitura, finalizar sem bipagem, forçar conclusão) sem tocar neles.
# ⚠️ `query(...).update({"status": ...})` em massa NÃO passa por aqui — se algum
# dia for criado, precisa gravar `completed_at` junto. NF de entrada não grava.
_DONE_STATUSES = {"completed", "interrupted"}


@event.listens_for(Order.status, "set")
def _stamp_completed_at(target, value, oldvalue, initiator):
    novo = value.value if hasattr(value, "value") else value
    antigo = oldvalue.value if hasattr(oldvalue, "value") else oldvalue
    if novo not in _DONE_STATUSES or novo == antigo:
        return
    ft = target.file_type.value if hasattr(target.file_type, "value") else target.file_type
    if ft == FileType.IMPORT.value:
        return
    target.completed_at = now_brasilia()
