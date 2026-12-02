"""
Teste mudança
WMS Kiwkiw - API Principal (FastAPI)
Entry point da aplicação backend.

Para rodar:
  pip install -r requirements.txt
  uvicorn backend.main:app --reload --port 8000

Documentação interativa (Swagger):
  http://localhost:8000/docs
"""

import os
import sys
import time
from dotenv import load_dotenv

# Carrega backend/.env ANTES de qualquer outro import do projeto — vários
# módulos (auth.py, inventory.py, billing_access_mail.py) leem variável de
# ambiente na hora do import ou da chamada. load_dotenv() nunca sobrescreve
# uma variável já definida no ambiente real (Railway), então não afeta
# produção — só preenche o que falta em dev local. Sem o arquivo, é um no-op.
load_dotenv(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"))

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from contextlib import asynccontextmanager

# Adiciona o diretório pai ao path para permitir imports relativos
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.database import init_db, get_db, SessionLocal
from backend.routers import (
    auth, orders, scanning, inventory, products, billing, billing_access,
    dashboard, returns as returns_router, settings as settings_router,
    client_supplies, crm, stock_excel, stock_values, inbound,
    expiry, seller_unscanned,
)
from backend import models
from backend.auth import hash_password


# ============================================================
# INICIALIZAÇÃO
# ============================================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    """Executa na inicialização e encerramento da API."""
    init_db()
    run_light_migrations()
    create_default_admin()
    yield


# Índices de performance (30/07/2026). Até então stock_movements (630k+ linhas)
# e scanning_logs só tinham a PK, e o caminho quente da bipagem fazia varredura
# completa da tabela a cada pedido concluído. O DDL é igual nos dois bancos —
# só a forma de checar a existência do índice muda.
PERF_INDEXES = [
    # estorno/anti-duplicata de estoque (stock_manager.py) + scanning.py
    ("ix_stock_movements_order_id",
     "CREATE INDEX IF NOT EXISTS ix_stock_movements_order_id ON stock_movements (order_id)"),
    # get_stock_report, get_sku_history, export — e o prefixo seller_id sozinho
    ("ix_stock_movements_seller_sku",
     "CREATE INDEX IF NOT EXISTS ix_stock_movements_seller_sku ON stock_movements (seller_id, sku)"),
    # get_movements / export CSV (inventory.py) — filtro por seller_id + intervalo
    # de movement_date; sem isso, telas de estoque com período largo (ex: 1 ano)
    # varrem a tabela toda e ordenam em memória (14/08/2026, pego via log de
    # SLOW REQUEST — GET /inventory/movements/{seller_id} levando 5-6s)
    ("ix_stock_movements_seller_date",
     "CREATE INDEX IF NOT EXISTS ix_stock_movements_seller_date ON stock_movements (seller_id, movement_date)"),
    # progresso da bipagem — 7 pontos distintos consultam por pedido
    ("ix_scanning_logs_order_id",
     "CREATE INDEX IF NOT EXISTS ix_scanning_logs_order_id ON scanning_logs (order_id)"),
    # scan-logs da sessão e trilha de auditoria
    ("ix_scanning_logs_session_id",
     "CREATE INDEX IF NOT EXISTS ix_scanning_logs_session_id ON scanning_logs (session_id)"),
    # Trilha de auditoria da bipagem (31/08/2026): a aba filtra e ORDENA por
    # timestamp, e a paginação exige um COUNT a mais na mesma condição. Sem este
    # índice, cada carregamento varre scanning_logs inteira e ordena em memória —
    # exatamente o que causou o SLOW REQUEST de 5-6s na tela de Estoque e levou
    # ao ix_stock_movements_seller_date em 14/08/2026.
    ("ix_scanning_logs_timestamp",
     "CREATE INDEX IF NOT EXISTS ix_scanning_logs_timestamp ON scanning_logs (timestamp)"),
    # get_session_orders / get_order / process_scan (01/08/2026) — sem isso,
    # buscar os itens de um pedido varre order_items inteira (8k+ linhas)
    ("ix_order_items_order_id",
     "CREATE INDEX IF NOT EXISTS ix_order_items_order_id ON order_items (order_id)"),
    # Faturamento reescrito (31/08/2026): a listagem do fechamento filtra
    # orders por (seller_id, imported_at dentro do mês). Sem este índice a
    # query varre a tabela orders inteira a cada carga da tela.
    # ⚠️ trava gravação em `orders` por alguns segundos no 1º boot do deploy.
    ("ix_orders_seller_imported",
     "CREATE INDEX IF NOT EXISTS ix_orders_seller_imported ON orders (seller_id, imported_at)"),
    # Agendamento de Inbound (23/10/2026): segurar NF por agendamento consulta
    # orders por inbound_appointment_id. Coluna nula na quase totalidade das linhas.
    ("ix_orders_inbound_appointment_id",
     "CREATE INDEX IF NOT EXISTS ix_orders_inbound_appointment_id ON orders (inbound_appointment_id)"),
    # Controle de Vencimentos (03/11/2026): o estorno recupera alocações
    # históricas por order_id (uma consulta por NF estornada). Tabela nasce
    # pelo create_all; os outros índices da feature estão em
    # ExpiryLine.__table_args__ / ExpiryNotice.__table_args__.
    ("ix_expiry_allocations_order",
     "CREATE INDEX IF NOT EXISTS ix_expiry_allocations_order ON expiry_allocations (order_id)"),
]


# Roda UMA vez, junto da criação da coluna `has_expiry` (mesma transação): o
# agendamento que já tinha vencimentos informados nasce com o toggle ligado.
INBOUND_HAS_EXPIRY_BACKFILL = (
    "UPDATE inbound_appointments SET has_expiry = TRUE WHERE id IN ("
    "SELECT n.appointment_id FROM inbound_nfs n "
    "JOIN expiry_lines e ON e.origin_inbound_nf_id = n.id "
    "WHERE e.active = TRUE)"
)


def run_light_migrations():
    """
    Migração compatível com SQLite (dev) e PostgreSQL (produção).
    Idempotente — roda toda vez e só aplica o que falta.
    """
    from sqlalchemy import text
    db = SessionLocal()
    try:
        db_url = os.environ.get("DATABASE_URL", "")
        is_postgres = db_url.startswith("postgres")

        # Índices de performance ficam numa lista à parte: são aplicados depois,
        # num laço com print em texto puro (ver comentário no laço).
        index_migrations = []

        # Unificação de 01/09/2026: quando as colunas valor_segurado/cubagem_m3
        # forem recém-criadas em billing_seller_params, roda-se um backfill único
        # a partir do fechamento mais recente de cada seller (ver mais abaixo).
        backfill_seller_valores = False

        if is_postgres:
            # PostgreSQL: usa information_schema em vez de PRAGMA
            def col_exists(table, column):
                r = db.execute(text(
                    "SELECT column_name FROM information_schema.columns "
                    "WHERE table_name=:t AND column_name=:c"
                ), {"t": table, "c": column}).fetchone()
                return r is not None

            migrations = []
            if not col_exists("picking_sessions", "file_type"):
                migrations.append("ALTER TABLE picking_sessions ADD COLUMN file_type VARCHAR(20) DEFAULT 'Saída' NOT NULL")
            if not col_exists("picking_sessions", "for_billing"):
                migrations.append("ALTER TABLE picking_sessions ADD COLUMN for_billing BOOLEAN DEFAULT TRUE NOT NULL")
            if not col_exists("sellers", "contact_email"):
                migrations.append("ALTER TABLE sellers ADD COLUMN contact_email TEXT")
            if not col_exists("sellers", "code"):
                migrations.append("ALTER TABLE sellers ADD COLUMN code TEXT")
            if not col_exists("sellers", "experience_file_path"):
                migrations.append("ALTER TABLE sellers ADD COLUMN experience_file_path TEXT")
            if not col_exists("users", "force_password_change"):
                migrations.append("ALTER TABLE users ADD COLUMN force_password_change BOOLEAN DEFAULT FALSE NOT NULL")
            if not col_exists("stock_movements", "nf_date"):
                migrations.append("ALTER TABLE stock_movements ADD COLUMN nf_date DATE")
            if not col_exists("kit_items", "product_id"):
                migrations.append("ALTER TABLE kit_items ADD COLUMN product_id INTEGER REFERENCES products(id)")
            # Coluna nova vai em index_migrations (print em texto puro), não em
            # migrations (print com emoji) — ver comentário mais abaixo sobre o
            # UnicodeEncodeError em console Windows.
            if not col_exists("orders", "reactivated_at"):
                index_migrations.append("ALTER TABLE orders ADD COLUMN reactivated_at TIMESTAMP")
            # Agendamento de Inbound (23/10/2026): coluna aditiva nula (so metadado no Postgres).
            if not col_exists("orders", "inbound_appointment_id"):
                index_migrations.append(
                    "ALTER TABLE orders ADD COLUMN inbound_appointment_id INTEGER "
                    "REFERENCES inbound_appointments(id)")
            # Valor unitário do seller no Portal (07/10/2026): nullable, sem default.
            if not col_exists("products", "seller_unit_value"):
                index_migrations.append(
                    "ALTER TABLE products ADD COLUMN seller_unit_value NUMERIC(12,2)")
            # Coluna aditiva pura: nullable, sem default → no Postgres é mudança
            # só de metadado (não reescreve linha, não trava a tabela).
            # NÃO há backfill de propósito: pedido concluído ANTES desta mudança
            # fica com a coluna vazia, e quem decide estorno trata
            # "COMPLETED/INTERRUPTED sem a coluna" como já baixado — ver
            # order_has_stock_applied() em services/stock_manager.py.
            if not col_exists("orders", "stock_applied_at"):
                index_migrations.append("ALTER TABLE orders ADD COLUMN stock_applied_at TIMESTAMP")
            # 17/09/2026: nf_key era VARCHAR(50) e estourava quando o import
            # monta a chave automática "NF_nome-do-seller" (sem coluna própria
            # na planilha) e o seller tem nome longo — StringDataRightTruncation
            # derrubava o import inteiro. Alargar é troca só de metadado no
            # Postgres (não reescreve a tabela).
            nf_key_len = db.execute(text(
                "SELECT character_maximum_length FROM information_schema.columns "
                "WHERE table_name='orders' AND column_name='nf_key'"
            )).fetchone()
            if nf_key_len and nf_key_len[0] is not None and nf_key_len[0] < 150:
                index_migrations.append("ALTER TABLE orders ALTER COLUMN nf_key TYPE VARCHAR(150)")
            # 17/09/2026: billing_box_prices.box_key era VARCHAR(20) e a caixa
            # "Próprio Saco de Embarque" (24 chars, 14/09/2026) estourava
            # StringDataRightTruncation no seed idempotente abaixo, todo boot —
            # silencioso em produção (cai no except de migrações leves), mas a
            # linha global dessa caixa nunca chegava a ser criada.
            box_key_len = db.execute(text(
                "SELECT character_maximum_length FROM information_schema.columns "
                "WHERE table_name='billing_box_prices' AND column_name='box_key'"
            )).fetchone()
            if box_key_len and box_key_len[0] is not None and box_key_len[0] < 30:
                index_migrations.append("ALTER TABLE billing_box_prices ALTER COLUMN box_key TYPE VARCHAR(30)")
            # 02/12/2026: várias caixas por NF — o snapshot do faturamento guarda
            # "3, 3, Própria M" numa coluna que era VARCHAR(50).
            line_box_len = db.execute(text(
                "SELECT character_maximum_length FROM information_schema.columns "
                "WHERE table_name='billing_closing_lines' AND column_name='box'"
            )).fetchone()
            if line_box_len and line_box_len[0] is not None and line_box_len[0] < 200:
                index_migrations.append("ALTER TABLE billing_closing_lines ALTER COLUMN box TYPE VARCHAR(200)")
            # 16/10/2026: scanning_logs.error_message 500 -> 2000. O motivo da
            # interrupção passou a ser montado a partir de uma lista de SKUs e
            # estourava os 500. Alargar VARCHAR no Postgres não reescreve a
            # tabela (só um bloqueio curto no 1º boot).
            err_len = db.execute(text(
                "SELECT character_maximum_length FROM information_schema.columns "
                "WHERE table_name='scanning_logs' AND column_name='error_message'"
            )).fetchone()
            if err_len and err_len[0] is not None and err_len[0] < 2000:
                index_migrations.append("ALTER TABLE scanning_logs ALTER COLUMN error_message TYPE VARCHAR(2000)")
            # Faturamento (01/09/2026): adicional por produto na NF B2B. Coluna
            # aditiva (default 0) nas duas tabelas de parâmetro. Vai em
            # index_migrations (print texto puro) — regra do emoji.
            if not col_exists("billing_seller_params", "adic_produto_b2b"):
                index_migrations.append(
                    "ALTER TABLE billing_seller_params ADD COLUMN adic_produto_b2b "
                    "DOUBLE PRECISION DEFAULT 0 NOT NULL")
            if not col_exists("billing_monthly_closings", "adic_produto_b2b"):
                index_migrations.append(
                    "ALTER TABLE billing_monthly_closings ADD COLUMN adic_produto_b2b "
                    "DOUBLE PRECISION DEFAULT 0 NOT NULL")
            # Faturamento (01/09/2026): franquia de produtos B2B (default 15).
            for _bt in ("billing_seller_params", "billing_monthly_closings"):
                if not col_exists(_bt, "franquia_produtos_b2b"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN franquia_produtos_b2b "
                        "INTEGER DEFAULT 15 NOT NULL")
            # Faturamento (09/09/2026): cobrança por faixa de pedidos B2C.
            for _bt in ("billing_seller_params", "billing_monthly_closings"):
                if not col_exists(_bt, "usar_faixas_pedidos"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN usar_faixas_pedidos "
                        "BOOLEAN DEFAULT FALSE NOT NULL")
                if not col_exists(_bt, "faixas_pedidos"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN faixas_pedidos TEXT DEFAULT '' NOT NULL")
                # Faturamento (01/10/2026): valor mínimo do plano (R$) para o B2C.
                if not col_exists(_bt, "valor_minimo_b2c"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN valor_minimo_b2c FLOAT DEFAULT 0 NOT NULL")
                # Faturamento (23/10/2026): recebimentos de carga (Agendamento de Inbound).
                if not col_exists(_bt, "franquia_recebimentos"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN franquia_recebimentos INTEGER DEFAULT 0 NOT NULL")
                if not col_exists(_bt, "valor_recebimento"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN valor_recebimento FLOAT DEFAULT 0 NOT NULL")
                # Faturamento (30/11/2026): cobrança por SKU cadastrado acima da franquia.
                if not col_exists(_bt, "franquia_skus"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN franquia_skus INTEGER DEFAULT 0 NOT NULL")
                if not col_exists(_bt, "valor_sku_adicional"):
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN valor_sku_adicional FLOAT DEFAULT 0 NOT NULL")
            for _c, _t in (("n_recebimentos", "INTEGER"), ("t_recebimentos", "FLOAT"), ("recebimentos_json", "TEXT"),
                           ("n_skus", "INTEGER"), ("t_skus", "FLOAT")):
                if not col_exists("billing_monthly_closings", _c):
                    index_migrations.append(f"ALTER TABLE billing_monthly_closings ADD COLUMN {_c} {_t}")
            # Faturamento (09/09/2026): mês de início do contrato do seller
            # (metadado do aviso de reajuste — só em billing_seller_params).
            # Usuário (01/10/2026): vínculo "por unidade" ou "por sellers".
            if not col_exists("users", "seller_scope"):
                index_migrations.append(
                    "ALTER TABLE users ADD COLUMN seller_scope VARCHAR(10) "
                    "DEFAULT 'sellers' NOT NULL")
            # Caixa padrão do seller no Scanner (05/11/2026).
            if not col_exists("sellers", "default_box"):
                index_migrations.append("ALTER TABLE sellers ADD COLUMN default_box VARCHAR(30)")
            # Lote nos vencimentos (09/11/2026): colunas aditivas nullable, sem
            # reescrever a tabela. Linhas antigas ficam "Sem lote".
            if not col_exists("expiry_lines", "lot_name"):
                index_migrations.append("ALTER TABLE expiry_lines ADD COLUMN lot_name VARCHAR(60)")
            if not col_exists("expiry_allocations", "lot_copiado"):
                index_migrations.append("ALTER TABLE expiry_allocations ADD COLUMN lot_copiado VARCHAR(60)")
            # "Seus produtos têm validade?" no agendamento (25/11/2026).
            if not col_exists("inbound_appointments", "has_expiry"):
                index_migrations.append(
                    "ALTER TABLE inbound_appointments ADD COLUMN has_expiry "
                    "BOOLEAN DEFAULT FALSE NOT NULL")
                index_migrations.append(INBOUND_HAS_EXPIRY_BACKFILL)
            if not col_exists("billing_seller_params", "inicio_contrato"):
                index_migrations.append(
                    "ALTER TABLE billing_seller_params ADD COLUMN inicio_contrato "
                    "VARCHAR(7) DEFAULT '' NOT NULL")
            # Unificação de 01/09/2026: valor segurado e cubagem viraram
            # parâmetros do seller. Colunas aditivas (default 0) SÓ em
            # billing_seller_params (a tabela de fechamento já as tinha).
            for _c in ("valor_segurado", "cubagem_m3"):
                if not col_exists("billing_seller_params", _c):
                    index_migrations.append(
                        f"ALTER TABLE billing_seller_params ADD COLUMN {_c} "
                        "DOUBLE PRECISION DEFAULT 0 NOT NULL")
                    backfill_seller_valores = True

            # Faturamento (02/09/2026): congela a quantidade de itens de cada NF
            # no snapshot do fechamento. Coluna aditiva nullable.
            if not col_exists("billing_closing_lines", "itens"):
                index_migrations.append(
                    "ALTER TABLE billing_closing_lines ADD COLUMN itens INTEGER")

            # Faturamento (01/10/2026): componentes da NF congelados à parte
            # (caixa B2B, adicional por produto, adicional manual B2C). Aditivas, nullable.
            for _c in ("valor_caixa_b2b", "adic_produto", "adic_manual"):
                if not col_exists("billing_closing_lines", _c):
                    index_migrations.append(
                        f"ALTER TABLE billing_closing_lines ADD COLUMN {_c} FLOAT")
            # Faturamento (02/10/2026): linha avulsa com "Repetir nos meses seguintes".
            if not col_exists("billing_closing_adjustments", "repetir"):
                index_migrations.append(
                    "ALTER TABLE billing_closing_adjustments ADD COLUMN repetir "
                    "BOOLEAN DEFAULT FALSE NOT NULL")
            if not col_exists("billing_closing_adjustments", "repeat_key"):
                index_migrations.append(
                    "ALTER TABLE billing_closing_adjustments ADD COLUMN repeat_key VARCHAR(36)")

            # Insumos do Cliente (23/09/2026): Balanço (ajuste de saldo) e regra
            # SUPPLY_OCCURRENCE (por consumo de outro insumo, com encadeamento).
            # As tabelas já existem desde 13-14/09/2026 — create_all não adiciona
            # coluna em tabela existente, então precisa da migração explícita aqui.
            if not col_exists("client_supply_entries", "is_balance"):
                index_migrations.append(
                    "ALTER TABLE client_supply_entries ADD COLUMN is_balance "
                    "BOOLEAN DEFAULT FALSE NOT NULL")
            if not col_exists("client_supply_rules", "source_supply_id"):
                index_migrations.append(
                    "ALTER TABLE client_supply_rules ADD COLUMN source_supply_id "
                    "INTEGER REFERENCES client_supplies(id)")
            # Enum nativo supplyruletype: adiciona 'SUPPLY_OCCURRENCE' se faltar —
            # mesmo padrão do 'INACTIVE' em orderstatus logo abaixo. Isolado com
            # commit próprio: ALTER TYPE ... ADD VALUE não pode dividir transação
            # com nada que use o valor novo.
            rule_enum_row = db.execute(text(
                "SELECT udt_name FROM information_schema.columns "
                "WHERE table_name='client_supply_rules' AND column_name='rule_type'"
            )).fetchone()
            if rule_enum_row:
                rule_enum_name = rule_enum_row[0]
                rule_enum_has_supply = db.execute(text(
                    "SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid "
                    "WHERE t.typname = :tn AND e.enumlabel = 'SUPPLY_OCCURRENCE'"
                ), {"tn": rule_enum_name}).fetchone()
                if rule_enum_has_supply is None:
                    db.execute(text(f"ALTER TYPE {rule_enum_name} ADD VALUE 'SUPPLY_OCCURRENCE'"))
                    db.commit()
                    print(f"[migracao] enum {rule_enum_name}: valor 'SUPPLY_OCCURRENCE' adicionado")

            # Enum nativo orderstatus: adiciona o valor 'INACTIVE' se ainda não
            # existir. Isolado com commit próprio — ALTER TYPE ... ADD VALUE não
            # pode dividir transação com nada que use o valor novo (ver CLAUDE.md,
            # mesma armadilha já documentada para movement_type).
            # ⚠️ O SQLAlchemy grava o NOME do membro do enum Python no Postgres
            # (ex.: 'CANCELLED', 'PENDING'), não o `.value` minúsculo — por isso
            # aqui é 'INACTIVE' maiúsculo, não 'inactive'.
            enum_type_row = db.execute(text(
                "SELECT udt_name FROM information_schema.columns "
                "WHERE table_name='orders' AND column_name='status'"
            )).fetchone()
            if enum_type_row:
                enum_type_name = enum_type_row[0]
                enum_has_inactive = db.execute(text(
                    "SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid "
                    "WHERE t.typname = :tn AND e.enumlabel = 'INACTIVE'"
                ), {"tn": enum_type_name}).fetchone()
                if enum_has_inactive is None:
                    db.execute(text(f"ALTER TYPE {enum_type_name} ADD VALUE 'INACTIVE'"))
                    db.commit()
                    print(f"[migracao] enum {enum_type_name}: valor 'INACTIVE' adicionado")

            # Índice checado à parte da coluna: se a coluna existir sem o índice
            # (criação parcial), ele ainda precisa ser criado. A condição olha o
            # índice de verdade para não reexecutar nada em toda inicialização.
            idx = db.execute(text(
                "SELECT indexname FROM pg_indexes "
                "WHERE tablename='kit_items' AND indexname='ix_kit_items_product_id'"
            )).fetchone()
            if idx is None:
                migrations.append("CREATE INDEX IF NOT EXISTS ix_kit_items_product_id ON kit_items (product_id)")

            # Índices de performance: checa o índice de verdade, não a coluna.
            existing_perf_idx = {
                r[0] for r in db.execute(text(
                    "SELECT indexname FROM pg_indexes "
                    "WHERE tablename IN ('stock_movements', 'scanning_logs', 'order_items', 'orders', 'expiry_allocations')"
                )).fetchall()
            }
            for idx_name, idx_sql in PERF_INDEXES:
                if idx_name not in existing_perf_idx:
                    index_migrations.append(idx_sql)

            db.execute(text("""
                CREATE TABLE IF NOT EXISTS user_sellers (
                    user_id   INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
                    seller_id INTEGER NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
                    PRIMARY KEY (user_id, seller_id)
                )
            """))

        else:
            # SQLite: comportamento original com PRAGMA
            rows = db.execute(text("PRAGMA table_info(picking_sessions)")).fetchall()
            existing = {r[1] for r in rows}
            migrations = []
            if "file_type" not in existing:
                migrations.append("ALTER TABLE picking_sessions ADD COLUMN file_type VARCHAR(20) DEFAULT 'Saída' NOT NULL")
            if "for_billing" not in existing:
                migrations.append("ALTER TABLE picking_sessions ADD COLUMN for_billing BOOLEAN DEFAULT 1 NOT NULL")

            rows_sel = db.execute(text("PRAGMA table_info(sellers)")).fetchall()
            existing_sel = {r[1] for r in rows_sel}
            if "contact_email" not in existing_sel:
                migrations.append("ALTER TABLE sellers ADD COLUMN contact_email TEXT")
            if "code" not in existing_sel:
                migrations.append("ALTER TABLE sellers ADD COLUMN code TEXT")
            if "experience_file_path" not in existing_sel:
                migrations.append("ALTER TABLE sellers ADD COLUMN experience_file_path TEXT")

            rows_usr = db.execute(text("PRAGMA table_info(users)")).fetchall()
            existing_usr = {r[1] for r in rows_usr}
            if "force_password_change" not in existing_usr:
                migrations.append("ALTER TABLE users ADD COLUMN force_password_change BOOLEAN DEFAULT 0 NOT NULL")
            # Vínculo por unidade (01/10/2026) — em index_migrations (print sem emoji)
            if "seller_scope" not in existing_usr:
                index_migrations.append(
                    "ALTER TABLE users ADD COLUMN seller_scope VARCHAR(10) "
                    "DEFAULT 'sellers' NOT NULL")

            _prod_cols = {r[1] for r in db.execute(text("PRAGMA table_info(products)")).fetchall()}
            if "seller_unit_value" not in _prod_cols:
                index_migrations.append(
                    "ALTER TABLE products ADD COLUMN seller_unit_value NUMERIC(12,2)")

            rows_mov = db.execute(text("PRAGMA table_info(stock_movements)")).fetchall()
            existing_mov = {r[1] for r in rows_mov}
            if "nf_date" not in existing_mov:
                migrations.append("ALTER TABLE stock_movements ADD COLUMN nf_date DATE")

            rows_ki = db.execute(text("PRAGMA table_info(kit_items)")).fetchall()
            existing_ki = {r[1] for r in rows_ki}
            if "product_id" not in existing_ki:
                migrations.append("ALTER TABLE kit_items ADD COLUMN product_id INTEGER REFERENCES products(id)")

            rows_ord = db.execute(text("PRAGMA table_info(orders)")).fetchall()
            existing_ord = {r[1] for r in rows_ord}
            if "reactivated_at" not in existing_ord:
                # Coluna nova vai em index_migrations (print em texto puro) — ver
                # comentário no ramo PostgreSQL acima.
                index_migrations.append("ALTER TABLE orders ADD COLUMN reactivated_at DATETIME")
            if "stock_applied_at" not in existing_ord:
                index_migrations.append("ALTER TABLE orders ADD COLUMN stock_applied_at DATETIME")
            # Caixa padrão do seller no Scanner (05/11/2026).
            _seller_cols = {r[1] for r in db.execute(text("PRAGMA table_info(sellers)")).fetchall()}
            if "default_box" not in _seller_cols:
                index_migrations.append("ALTER TABLE sellers ADD COLUMN default_box VARCHAR(30)")
            # Lote nos vencimentos (09/11/2026) — mesmo critério do ramo PostgreSQL.
            _el_cols = {r[1] for r in db.execute(text("PRAGMA table_info(expiry_lines)")).fetchall()}
            if _el_cols and "lot_name" not in _el_cols:
                index_migrations.append("ALTER TABLE expiry_lines ADD COLUMN lot_name VARCHAR(60)")
            _ea_cols = {r[1] for r in db.execute(text("PRAGMA table_info(expiry_allocations)")).fetchall()}
            if _ea_cols and "lot_copiado" not in _ea_cols:
                index_migrations.append("ALTER TABLE expiry_allocations ADD COLUMN lot_copiado VARCHAR(60)")
            # "Seus produtos têm validade?" no agendamento (25/11/2026).
            _ia_cols = {r[1] for r in db.execute(text("PRAGMA table_info(inbound_appointments)")).fetchall()}
            if _ia_cols and "has_expiry" not in _ia_cols:
                index_migrations.append(
                    "ALTER TABLE inbound_appointments ADD COLUMN has_expiry "
                    "BOOLEAN DEFAULT 0 NOT NULL")
                index_migrations.append(INBOUND_HAS_EXPIRY_BACKFILL)
            if "inbound_appointment_id" not in existing_ord:
                index_migrations.append(
                    "ALTER TABLE orders ADD COLUMN inbound_appointment_id INTEGER "
                    "REFERENCES inbound_appointments(id)")

            # Faturamento (01/09/2026): adicional por produto + franquia na NF B2B.
            for _bt in ("billing_seller_params", "billing_monthly_closings"):
                _cols = {r[1] for r in db.execute(text(f"PRAGMA table_info({_bt})")).fetchall()}
                if "adic_produto_b2b" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN adic_produto_b2b FLOAT DEFAULT 0 NOT NULL")
                if "franquia_produtos_b2b" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN franquia_produtos_b2b INTEGER DEFAULT 15 NOT NULL")
                # Faturamento (09/09/2026): cobrança por faixa de pedidos B2C.
                if "usar_faixas_pedidos" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN usar_faixas_pedidos BOOLEAN DEFAULT 0 NOT NULL")
                if "faixas_pedidos" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN faixas_pedidos TEXT DEFAULT '' NOT NULL")
                # Faturamento (01/10/2026): valor mínimo do plano (R$) para o B2C.
                if "valor_minimo_b2c" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN valor_minimo_b2c FLOAT DEFAULT 0 NOT NULL")
                # Faturamento (23/10/2026): recebimentos de carga (Agendamento de Inbound).
                if "franquia_recebimentos" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN franquia_recebimentos INTEGER DEFAULT 0 NOT NULL")
                if "valor_recebimento" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN valor_recebimento FLOAT DEFAULT 0 NOT NULL")
                # Faturamento (30/11/2026): cobrança por SKU cadastrado acima da franquia.
                if "franquia_skus" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN franquia_skus INTEGER DEFAULT 0 NOT NULL")
                if "valor_sku_adicional" not in _cols:
                    index_migrations.append(
                        f"ALTER TABLE {_bt} ADD COLUMN valor_sku_adicional FLOAT DEFAULT 0 NOT NULL")
            _bmc_cols = {r[1] for r in db.execute(
                text("PRAGMA table_info(billing_monthly_closings)")).fetchall()}
            for _c, _t in (("n_recebimentos", "INTEGER"), ("t_recebimentos", "FLOAT"), ("recebimentos_json", "TEXT"),
                           ("n_skus", "INTEGER"), ("t_skus", "FLOAT")):
                if _c not in _bmc_cols:
                    index_migrations.append(f"ALTER TABLE billing_monthly_closings ADD COLUMN {_c} {_t}")
                if _bt == "billing_seller_params" and "inicio_contrato" not in _cols:
                    index_migrations.append(
                        "ALTER TABLE billing_seller_params ADD COLUMN inicio_contrato "
                        "VARCHAR(7) DEFAULT '' NOT NULL")
            # Unificação de 01/09/2026: valor segurado e cubagem viraram
            # parâmetros do seller. Colunas aditivas SÓ em billing_seller_params.
            _sp_cols = {r[1] for r in db.execute(
                text("PRAGMA table_info(billing_seller_params)")).fetchall()}
            for _c in ("valor_segurado", "cubagem_m3"):
                if _c not in _sp_cols:
                    index_migrations.append(
                        f"ALTER TABLE billing_seller_params ADD COLUMN {_c} FLOAT DEFAULT 0 NOT NULL")
                    backfill_seller_valores = True
            # Faturamento (02/09/2026): itens da NF congelados no snapshot.
            _bcl_cols = {r[1] for r in db.execute(
                text("PRAGMA table_info(billing_closing_lines)")).fetchall()}
            if "itens" not in _bcl_cols:
                index_migrations.append(
                    "ALTER TABLE billing_closing_lines ADD COLUMN itens INTEGER")
            # Faturamento (01/10/2026): componentes da NF congelados à parte.
            for _c in ("valor_caixa_b2b", "adic_produto", "adic_manual"):
                if _c not in _bcl_cols:
                    index_migrations.append(
                        f"ALTER TABLE billing_closing_lines ADD COLUMN {_c} FLOAT")
            # Faturamento (02/10/2026): linha avulsa com "Repetir nos meses seguintes".
            _bca_cols = {r[1] for r in db.execute(
                text("PRAGMA table_info(billing_closing_adjustments)")).fetchall()}
            if "repetir" not in _bca_cols:
                index_migrations.append(
                    "ALTER TABLE billing_closing_adjustments ADD COLUMN repetir "
                    "BOOLEAN DEFAULT 0 NOT NULL")
            if "repeat_key" not in _bca_cols:
                index_migrations.append(
                    "ALTER TABLE billing_closing_adjustments ADD COLUMN repeat_key VARCHAR(36)")

            # Insumos do Cliente (23/09/2026): Balanço + regra SUPPLY_OCCURRENCE.
            # SQLite não tem enum nativo — só as 2 colunas precisam de migração.
            _cse_cols = {r[1] for r in db.execute(
                text("PRAGMA table_info(client_supply_entries)")).fetchall()}
            if "is_balance" not in _cse_cols:
                index_migrations.append(
                    "ALTER TABLE client_supply_entries ADD COLUMN is_balance BOOLEAN DEFAULT 0 NOT NULL")
            _csr_cols = {r[1] for r in db.execute(
                text("PRAGMA table_info(client_supply_rules)")).fetchall()}
            if "source_supply_id" not in _csr_cols:
                index_migrations.append(
                    "ALTER TABLE client_supply_rules ADD COLUMN source_supply_id "
                    "INTEGER REFERENCES client_supplies(id)")

            # Ver comentário no ramo PostgreSQL: o índice é checado à parte da coluna.
            idx_ki = {r[1] for r in db.execute(text("PRAGMA index_list(kit_items)")).fetchall()}
            if "ix_kit_items_product_id" not in idx_ki:
                migrations.append("CREATE INDEX IF NOT EXISTS ix_kit_items_product_id ON kit_items (product_id)")

            # Índices de performance: mesma checagem do ramo PostgreSQL, via PRAGMA.
            existing_perf_idx = set()
            for _tbl in ("stock_movements", "scanning_logs", "order_items", "orders", "expiry_allocations"):
                existing_perf_idx |= {
                    r[1] for r in db.execute(text(f"PRAGMA index_list({_tbl})")).fetchall()
                }
            for idx_name, idx_sql in PERF_INDEXES:
                if idx_name not in existing_perf_idx:
                    index_migrations.append(idx_sql)

            db.execute(text("""
                CREATE TABLE IF NOT EXISTS user_sellers (
                    user_id   INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
                    seller_id INTEGER NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
                    PRIMARY KEY (user_id, seller_id)
                )
            """))

        for sql in migrations:
            db.execute(text(sql))
            print(f"✅ Migração aplicada: {sql}")
        db.commit()

        # Índices de performance em laço à parte, com print em TEXTO PURO:
        # emoji em migração estoura UnicodeEncodeError em console Windows (cp1252)
        # e derruba o startup do backend — ver CLAUDE.md.
        for sql in index_migrations:
            db.execute(text(sql))
            print(f"[migracao] indice criado: {sql}")
        if index_migrations:
            db.commit()

        # ── Backfill único: valor_segurado / cubagem_m3 do seller ──────────────
        # Roda só quando as colunas acabaram de ser criadas (unificação de
        # 01/09/2026). Para cada seller com registro de parâmetros, copia os dois
        # valores do fechamento de ref_month mais alto que já exista — assim o
        # valor segurado digitado antes da unificação não se perde. Um só disparo:
        # depois disso a coluna já existe e o bloco nem entra.
        if backfill_seller_valores:
            res_bf = db.execute(text("""
                UPDATE billing_seller_params AS sp
                   SET valor_segurado = COALESCE(mc.valor_segurado, 0),
                       cubagem_m3     = COALESCE(mc.cubagem_m3, 0)
                  FROM (
                       SELECT c.seller_id, c.valor_segurado, c.cubagem_m3
                         FROM billing_monthly_closings c
                         JOIN (
                              SELECT seller_id, MAX(ref_month) AS mx
                                FROM billing_monthly_closings
                               GROUP BY seller_id
                         ) t ON t.seller_id = c.seller_id AND t.mx = c.ref_month
                  ) AS mc
                 WHERE mc.seller_id = sp.seller_id
            """) if is_postgres else text("""
                UPDATE billing_seller_params
                   SET valor_segurado = COALESCE((
                           SELECT c.valor_segurado FROM billing_monthly_closings c
                            WHERE c.seller_id = billing_seller_params.seller_id
                            ORDER BY c.ref_month DESC LIMIT 1), 0),
                       cubagem_m3 = COALESCE((
                           SELECT c.cubagem_m3 FROM billing_monthly_closings c
                            WHERE c.seller_id = billing_seller_params.seller_id
                            ORDER BY c.ref_month DESC LIMIT 1), 0)
                 WHERE EXISTS (
                           SELECT 1 FROM billing_monthly_closings c
                            WHERE c.seller_id = billing_seller_params.seller_id)
            """))
            db.commit()
            if res_bf.rowcount:
                print(f"[migracao] backfill valor_segurado/cubagem: {res_bf.rowcount} seller(s)")

        # ── Seed idempotente da tabela GLOBAL de adicional por caixa ───────────
        # A tabela em si é criada por Base.metadata.create_all (init_db). Aqui só
        # garantimos as chaves canônicas (16 desde 13/09/2026, ver CANONICAL_BOXES)
        # com price NULL (= sem adicional) se faltarem. Chaves antigas fora da
        # lista (ex.: "Própria" pré-13/09) não são removidas.
        from backend.services.billing_calc import CANONICAL_BOXES
        for _bk in CANONICAL_BOXES:
            db.execute(text(
                "INSERT INTO billing_box_prices (box_key, price) "
                "SELECT :bk, NULL "
                "WHERE NOT EXISTS (SELECT 1 FROM billing_box_prices WHERE box_key = :bk)"
            ), {"bk": _bk})
        db.commit()

        # ── Backfill do vínculo componente de kit → produto ────────────────────
        # Preenche apenas onde ainda está NULL e o SKU casa exatamente com um
        # produto ativo do MESMO seller do kit. Nunca altera component_sku.
        # O que não casar segue NULL e aparece na tela /kits/vincular.
        # "AND p.active" (sem = TRUE / = 1) funciona nos dois bancos.
        res = db.execute(text("""
            UPDATE kit_items
               SET product_id = (
                   SELECT p.id
                     FROM products p
                     JOIN kits k ON k.id = kit_items.kit_id
                    WHERE p.seller_id = k.seller_id
                      AND p.sku = kit_items.component_sku
                      AND p.active
                    LIMIT 1
               )
             WHERE product_id IS NULL
        """))
        db.commit()
        if res.rowcount:
            print(f"✅ Backfill kit_items.product_id: {res.rowcount} linha(s) avaliada(s)")

        # ── Carga do historico "SKUs nao bipados" (idempotente) ────────────────
        from backend.services import unscanned_backfill
        unscanned_backfill.run(db)
    except Exception as e:
        print(f"⚠️  Aviso em migrações leves: {e}")
    finally:
        db.close()


def create_default_admin():
    """Cria o usuário admin padrão se o banco estiver vazio."""
    db = SessionLocal()
    try:
        if db.query(models.User).count() == 0:
            unit = models.Unit(
                name="Unidade 1",
                location="São Paulo, SP",
                responsible="Flávio",
            )
            db.add(unit)
            db.flush()

            admin = models.User(
                name="Administrador",
                email="admin@kiwkiw.com.br",
                password_hash=hash_password("kiwkiw2024"),
                role=models.UserRole.ADMIN,
                unit_id=unit.id,
            )
            db.add(admin)
            db.commit()
            print("✅ Usuário admin criado: admin@kiwkiw.com.br / kiwkiw2024")
    except Exception as e:
        print(f"⚠️  Aviso na criação do admin: {e}")
    finally:
        db.close()


# ============================================================
# APLICAÇÃO
# ============================================================

app = FastAPI(
    title="WMS Kiwkiw API",
    description="""
    Sistema de Gerenciamento de Armazém da Kiwkiw.

    ## Módulos
    * **Auth** — Login e autenticação JWT
    * **Pedidos** — Importação e gestão de pedidos dos ERPs
    * **Bipagem** — Interface de scanning para operadores
    * **Estoque** — Posições e movimentações de estoque
    * **Cadastros** — Produtos, kits, sellers, usuários
    * **Faturamento** — Configurações e relatórios de cobrança
    * **Dashboard** — Cockpit gerencial e portal do seller

    ## Roles de Acesso
    * **admin**    — Acesso total. Único que importa pedidos e cadastra usuários/sellers
    * **manager**  — Gerente: vê e edita somente seu grupo de sellers
    * **operator** — Operador: bipagem dos sellers que atende
    * **client**   — Cliente (seller): portal somente leitura
    """,
    version="1.0.0",
    contact={"name": "Kiwkiw WMS", "email": "admin@kiwkiw.com.br"},
    lifespan=lifespan,
)

# CORS
_origins_env = os.environ.get("ALLOWED_ORIGINS", "*")
ALLOWED_ORIGINS = [o.strip() for o in _origins_env.split(",")] if _origins_env != "*" else ["*"]

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)

SLOW_REQUEST_THRESHOLD_SECONDS = 3.0


@app.middleware("http")
async def log_slow_requests(request: Request, call_next):
    start = time.time()
    response = await call_next(request)
    duration = time.time() - start
    if duration >= SLOW_REQUEST_THRESHOLD_SECONDS:
        print(f"SLOW REQUEST: {request.method} {request.url.path} -> {int(duration * 1000)}ms")
    return response


# Arquivos estáticos
MEDIA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "media")
os.makedirs(MEDIA_DIR, exist_ok=True)
app.mount("/media", StaticFiles(directory=MEDIA_DIR), name="media")

EXPORT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "exports")
os.makedirs(EXPORT_DIR, exist_ok=True)
app.mount("/exports", StaticFiles(directory=EXPORT_DIR), name="exports")


# ============================================================
# ROUTERS
# ============================================================

app.include_router(auth.router)
app.include_router(orders.router)
app.include_router(scanning.router)
app.include_router(inventory.router)
app.include_router(products.router)
app.include_router(billing.router)
app.include_router(billing_access.router)
app.include_router(dashboard.router)
app.include_router(returns_router.router)
app.include_router(settings_router.router)
app.include_router(client_supplies.router)
app.include_router(crm.router)
app.include_router(stock_excel.router)
app.include_router(stock_values.router)
app.include_router(inbound.router)
app.include_router(expiry.router)
app.include_router(seller_unscanned.router)


# ============================================================
# HEALTH CHECK
# ============================================================

@app.on_event("startup")
async def startup_event():
    """Auto-inicia o watcher de pasta se estava habilitado."""
    try:
        db = SessionLocal()
        try:
            enabled = db.query(models.AppSetting).filter(
                models.AppSetting.key == "watcher_enabled"
            ).first()
            if enabled and enabled.value == "true":
                inbox = db.query(models.AppSetting).filter(
                    models.AppSetting.key == "inbox_folder"
                ).first()
                proc = db.query(models.AppSetting).filter(
                    models.AppSetting.key == "processed_folder"
                ).first()
                interval = db.query(models.AppSetting).filter(
                    models.AppSetting.key == "watcher_interval_sec"
                ).first()
                if inbox and inbox.value:
                    from backend.services import folder_watcher
                    folder_watcher.start(
                        inbox_path=inbox.value,
                        processed_path=proc.value if proc else "",
                        interval_sec=int(interval.value or 30) if interval else 30,
                    )
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] watcher não iniciado: {e}")


@app.get("/", tags=["Health"])
def root():
    return {
        "status": "ok",
        "app": "WMS Kiwkiw",
        "version": "1.0.0",
        "docs": "/docs",
    }


@app.get("/health", tags=["Health"])
def health():
    return {"status": "healthy"}
