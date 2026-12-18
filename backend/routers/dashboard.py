"""
WMS Kiwkiw - Router do Cockpit / Dashboard
Dados gerenciais para o master e portal do seller.

REGRA DE DATA (importante):
-----------------------------
O filtro de data do dashboard usa SEMPRE o timestamp do upload
(`Order.imported_at` / `PickingSession.created_at`), NUNCA a data
de emissão da NF (`Order.order_date`). A data da NF fica guardada
só para auditoria. Default = hoje; o usuário pode escolher um dia
passado via parâmetro `target_date`.
"""

import os
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, Query, HTTPException
from sqlalchemy.orm import Session, joinedload
from sqlalchemy import func, case, or_, text

from ..database import get_db
from ..auth import get_current_user
from .. import models, schemas
from ..timezone_utils import now_brasilia, today_brasilia

router = APIRouter(prefix="/dashboard", tags=["Dashboard"])


# ─── Helpers ─────────────────────────────────────────────────────

def _imported_on(d_from: date, d_to: Optional[date] = None):
    """Expressão SQL: DATE(imported_at) entre d_from e d_to (inclusive).
    Sem d_to = um dia só. Compatível SQLite/PG."""
    if d_to is None or d_to == d_from:
        return func.date(models.Order.imported_at) == d_from
    return func.date(models.Order.imported_at).between(d_from, d_to)


def _session_created_on(d_from: date, d_to: Optional[date] = None):
    """Expressão SQL para sessões criadas no dia/período alvo."""
    if d_to is None or d_to == d_from:
        return func.date(models.PickingSession.created_at) == d_from
    return func.date(models.PickingSession.created_at).between(d_from, d_to)


def _scan_on(d_from: date, d_to: date):
    """Expressão SQL para bipagens no dia/período alvo."""
    if d_to == d_from:
        return func.date(models.ScanningLog.timestamp) == d_from
    return func.date(models.ScanningLog.timestamp).between(d_from, d_to)


def _saida_only():
    """
    Expressão SQL: só NF de SAÍDA.

    O Dashboard Master é uma ferramenta de EXPEDIÇÃO — KPIs, checagens (P6/P8/
    P10/P12), sellers com pedidos, produtividade e resumo por unidade descrevem
    o fluxo de saída. NF de entrada nunca teve nada a ver com isso e, desde
    24/08/2026, tem regra de estoque própria, então foi tirada dos números
    (decisão do dono do sistema).

    ⚠️ `Order.file_type` é NULLABLE (models.py): `!= IMPORT` sozinho devolveria
    NULL para essas linhas e as sumiria dos totais em silêncio. NULL conta como
    saída, que é o default da coluna.

    ⚠️ NÃO se aplica a "Uploads do Dia", que lista PickingSession e continua
    mostrando os uploads de entrada de propósito — senão o admin subiria um
    arquivo de entrada e ele desapareceria da tela sem deixar rastro.
    """
    return or_(
        models.Order.file_type.is_(None),
        models.Order.file_type != models.FileType.IMPORT,
    )


@router.get("/available-dates", response_model=list[date])
def available_dates(
    limit: int = 30,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Retorna as últimas N datas que tiveram uploads (pra alimentar o
    date-picker do dashboard). Ordenadas da mais recente pra mais antiga.
    """
    rows = (
        db.query(func.date(models.Order.imported_at).label("d"))
        .group_by("d")
        .order_by(func.date(models.Order.imported_at).desc())
        .limit(limit)
        .all()
    )
    # func.date() retorna string em SQLite; normaliza para date
    out = []
    for (d,) in rows:
        if isinstance(d, date):
            out.append(d)
        elif isinstance(d, str):
            try:
                out.append(datetime.strptime(d, "%Y-%m-%d").date())
            except ValueError:
                continue
    return out


@router.get("/debug")
def debug_state(
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Endpoint de diagnóstico — retorna o estado bruto do banco.
    Abrir em http://localhost:8000/dashboard/debug com token válido
    (o próprio frontend envia o token, então basta navegar por lá).
    """
    today = today_brasilia()
    orders_total = db.query(func.count(models.Order.id)).scalar() or 0
    sessions_total = db.query(func.count(models.PickingSession.id)).scalar() or 0

    # Agrupa orders por DATE(imported_at)
    by_date = db.query(
        func.date(models.Order.imported_at).label("d"),
        func.count(models.Order.id).label("c"),
    ).group_by("d").order_by("d").all()

    sessions = db.query(models.PickingSession).order_by(models.PickingSession.id.desc()).limit(10).all()

    return {
        "server_today": today.isoformat(),
        "orders_total": orders_total,
        "sessions_total": sessions_total,
        "orders_by_import_date": [{"date": str(d), "count": c} for d, c in by_date],
        "recent_sessions": [
            {
                "id": s.id,
                "session_date": s.session_date.isoformat() if s.session_date else None,
                "created_at_date": s.created_at.date().isoformat() if s.created_at else None,
                "unit_id": s.unit_id,
                "status": s.status.value if hasattr(s.status, "value") else str(s.status),
                "total_orders": s.total_orders,
                "has_separation_pdf": bool(s.separation_pdf),
                "has_expedition_pdf": bool(s.expedition_pdf),
            }
            for s in sessions
        ],
        "current_user": {
            "id": current_user.id,
            "name": current_user.name,
            "unit_id": current_user.unit_id,
            "role": current_user.role.value if hasattr(current_user.role, "value") else str(current_user.role),
        },
    }


# ─── Endpoint principal ──────────────────────────────────────────

@router.get("/master", response_model=schemas.DashboardStats)
def master_dashboard(
    target_date: Optional[date] = None,
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    unit_id: Optional[int] = None,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Cockpit gerencial. Mostra o que foi importado no dia `target_date`
    (default = hoje) ou no período `date_from`..`date_to` (18/12/2026: tudo
    soma o período; com mais de um dia, as checagens P6/P8/P10/P12 e
    "Uploads do Dia" não são calculadas — decisão do dono). Pode filtrar por
    unidade.
    Manager: vê todas as unidades, igual admin (decisão de 09/09/2026). O
    seletor do topo ganhou a opção "Todas"; escolhendo uma unidade específica,
    o gerente vê a unidade inteira, não só os sellers que atende.
    """
    if date_from or date_to:
        d_from = date_from or date_to
        d_to = date_to or date_from
        if d_from > d_to:
            d_from, d_to = d_to, d_from
    else:
        d_from = d_to = target_date or today_brasilia()
    target = d_from
    is_range = d_from != d_to
    user_role = current_user.role.value if hasattr(current_user.role, "value") else current_user.role

    # ── Filtro automático por sellers do gerente: DESATIVADO em 09/09/2026 ─
    # O gerente passou a enxergar todas as unidades (mesmo comportamento do
    # admin nesta tela). Mantido como lista vazia para não filtrar nada.
    manager_seller_ids: list[int] = []

    # ── Base: orders importados no dia alvo ─────────────────────
    # Filtragem por unidade via seller.unit_id — não usa Order.unit_id
    # (campo denormalizado que pode estar desatualizado em pedidos históricos)
    # Pedido cancelado (ex.: duplicata de upload removida) nunca entra nas
    # estatísticas do cockpit — só fica rastreável na Trilha de Auditoria.
    # Pedido de seller inativo também não entra nas estatísticas — mesma lógica
    # do cancelado (ver CLAUDE.md → "Seller inativo — onde pode e onde não pode aparecer").
    active_sellers = db.query(models.Seller.id).filter(models.Seller.active == True).scalar_subquery()
    base_filter = [
        _imported_on(d_from, d_to),
        models.Order.status != models.OrderStatus.CANCELLED,
        models.Order.status != models.OrderStatus.INACTIVE,
        models.Order.seller_id.in_(active_sellers),
        _saida_only(),
    ]
    if unit_id:
        sellers_in_unit = db.query(models.Seller.id).filter(
            models.Seller.unit_id == unit_id,
        ).scalar_subquery()
        base_filter.append(models.Order.seller_id.in_(sellers_in_unit))
    if manager_seller_ids:
        base_filter.append(models.Order.seller_id.in_(manager_seller_ids))

    total = db.query(func.count(models.Order.id)).filter(*base_filter).scalar() or 0

    # Contadores por status (enum → valor nativo do SQLAlchemy)
    status_counts: dict[str, int] = {}
    for status_enum in models.OrderStatus:
        c = db.query(func.count(models.Order.id)).filter(
            *base_filter,
            models.Order.status == status_enum,
        ).scalar() or 0
        status_counts[status_enum.value] = c

    interrupted = status_counts.get(models.OrderStatus.INTERRUPTED.value, 0)
    # No Dashboard Master, interrompido conta como concluído para a logística interna
    # (não afeta o Portal do Seller, que tem sua própria contagem em seller_dashboard()).
    completed = status_counts.get(models.OrderStatus.COMPLETED.value, 0) + interrupted
    pending = total - completed
    completion_rate = round((completed / total * 100) if total > 0 else 0, 1)

    # ── "Em Bipagem": pedidos ainda pendentes dentro de cards já em andamento ──
    # O status "scanning" do pedido é transitório demais pra servir de KPI (some em
    # segundos quando o pedido tem poucos itens). Em vez disso, replica a mesma regra
    # de card do kanban de Manuseios (get_session_cards em scanning.py): um card
    # (sessão + seller) está "em processo" quando pelo menos 1 pedido dele já foi
    # concluído/interrompido mas nem todos. Soma os pedidos que ainda faltam bipar
    # nesses cards — de propósito, de TODAS as unidades, ignorando o filtro de
    # unidade selecionado no topo do Dashboard.
    scanning_sessions = db.query(models.PickingSession).filter(
        _session_created_on(d_from, d_to),
    ).options(
        joinedload(models.PickingSession.orders).joinedload(models.Order.seller)
    ).all()

    scanning = 0
    for sess in scanning_sessions:
        seller_orders: dict[int, list] = {}
        for order in sess.orders:
            if order.seller is not None and not order.seller.active:
                continue
            if order.status in (models.OrderStatus.CANCELLED, models.OrderStatus.INACTIVE):
                continue
            # Este laço monta o KPI em Python, então não passa por base_filter:
            # o recorte de saída precisa ser repetido à mão. Sem isso o cartão
            # "Em Bipagem" contava conferência de entrada num painel cujo
            # "Total de Pedidos" ficava em zero.
            if order.file_type == models.FileType.IMPORT:
                continue
            seller_orders.setdefault(order.seller_id, []).append(order)
        for sid, sorders in seller_orders.items():
            s_total = len(sorders)
            s_done = sum(
                1 for o in sorders
                if o.status in (models.OrderStatus.COMPLETED, models.OrderStatus.INTERRUPTED)
            )
            if 0 < s_done < s_total:
                scanning += (s_total - s_done)

    # ── Sessões criadas no dia alvo ─────────────────────────────
    # Não usar PickingSession.unit_id (denormalizado — grava a unidade de quem
    # fez o upload, não a dos sellers de dentro do arquivo). Quando há unidade
    # selecionada, restringe às sessões que têm pedido de algum seller real
    # daquela unidade.
    session_filter = [_session_created_on(d_from, d_to)]
    if unit_id:
        sessions_with_unit_orders = db.query(models.Order.session_id).filter(
            models.Order.status != models.OrderStatus.CANCELLED,
            models.Order.status != models.OrderStatus.INACTIVE,
            models.Order.seller_id.in_(sellers_in_unit),
        ).distinct().scalar_subquery()
        session_filter.append(models.PickingSession.id.in_(sessions_with_unit_orders))

    active_sessions = db.query(func.count(models.PickingSession.id)).filter(
        *session_filter,
        models.PickingSession.status != models.OrderStatus.COMPLETED,
    ).scalar() or 0

    # ── Resumo por unidade ──────────────────────────────────────
    # Deriva a unidade de cada pedido pelo seller (seller.unit_id),
    # evitando depender do campo denormalizado order.unit_id.
    units = db.query(models.Unit).filter(models.Unit.active == True).order_by(models.Unit.name).all()
    units_summary = []
    for unit in units:
        if unit_id and unit_id != unit.id and user_role not in ("admin", "manager"):
            units_summary.append({
                "unit_id": unit.id, "unit_name": unit.name,
                "total": 0, "completed": 0, "pct": 0,
            })
            continue

        # Sellers ATIVOS que pertencem a esta unidade. Este bloco monta o próprio
        # filtro (não reaproveita base_filter), então o recorte precisa ser explícito.
        sellers_of_unit = db.query(models.Seller.id).filter(
            models.Seller.unit_id == unit.id,
            models.Seller.active == True,
        ).scalar_subquery()

        unit_filter = [
            _imported_on(d_from, d_to),
            models.Order.status != models.OrderStatus.CANCELLED,
            models.Order.status != models.OrderStatus.INACTIVE,
            models.Order.seller_id.in_(sellers_of_unit),
            _saida_only(),
        ]
        if manager_seller_ids:
            unit_filter.append(models.Order.seller_id.in_(manager_seller_ids))

        u_total = db.query(func.count(models.Order.id)).filter(*unit_filter).scalar() or 0
        u_done  = db.query(func.count(models.Order.id)).filter(
            *unit_filter,
            models.Order.status.in_([models.OrderStatus.COMPLETED, models.OrderStatus.INTERRUPTED]),
        ).scalar() or 0
        units_summary.append({
            "unit_id": unit.id,
            "unit_name": unit.name,
            "total": u_total,
            "completed": u_done,
            "pct": round((u_done / u_total * 100) if u_total > 0 else 0, 1),
        })

    # ── Sellers com pedidos no dia alvo ─────────────────────────
    # Usa case() para somar pedidos COMPLETED ou INTERRUPTED (interrompido conta como
    # concluído no Dashboard Master) — portável entre SQLite e PG
    completed_expr = func.sum(
        case((models.Order.status.in_([models.OrderStatus.COMPLETED, models.OrderStatus.INTERRUPTED]), 1), else_=0)
    ).label("completed_count")

    sellers_rows = db.query(
        models.Seller.id,
        models.Seller.trade_name,
        func.count(models.Order.id).label("order_count"),
        completed_expr,
    ).join(
        models.Order, models.Order.seller_id == models.Seller.id
    ).filter(
        *base_filter,
    ).group_by(models.Seller.id, models.Seller.trade_name).all()

    sellers_with_orders = [
        {
            "seller_id": r.id,
            "seller_name": r.trade_name,
            "total": r.order_count,
            "completed": int(r.completed_count or 0),
            "pct": round((int(r.completed_count or 0) / r.order_count * 100) if r.order_count > 0 else 0, 1),
        }
        for r in sellers_rows
    ]

    # ── Scans recentes (últimas 2 horas, independente do target_date) ──
    # Com período de mais de um dia (18/12/2026): os 10 últimos DENTRO do período.
    recent_time_filter = (
        _scan_on(d_from, d_to) if is_range
        else models.ScanningLog.timestamp >= now_brasilia() - timedelta(hours=2)
    )
    recent_logs = db.query(models.ScanningLog).filter(
        recent_time_filter,
        models.ScanningLog.is_error == False,
        # Marcadores de pausa/retomada e de interrupção não são bipagem — o
        # painel mostra o que foi conferido, não eventos de controle.
        models.ScanningLog.sku.notin_(["PAUSE", "RESUME", "INTERRUPT"]),
    ).order_by(models.ScanningLog.timestamp.desc()).limit(10).all()

    recent_scans = [
        {
            "timestamp": log.timestamp.strftime("%H:%M:%S"),
            "operator": log.operator.name if log.operator else "N/A",
            "sku": log.sku,
            "order_nf": log.order.nf_number if log.order else "N/A",
        }
        for log in recent_logs
    ]

    # ── Alertas ─────────────────────────────────────────────────
    alerts = []
    no_carrier = db.query(func.count(models.Order.id)).filter(
        *base_filter, models.Order.carrier == None,
    ).scalar() or 0
    if no_carrier > 0:
        alerts.append({"type": "warning", "message": f"{no_carrier} pedidos sem transportadora definida"})
    if interrupted > 0:
        alerts.append({"type": "error", "message": f"{interrupted} pedidos interrompidos — verificar com operador"})

    # ── Lê configurações de checagens ───────────────────────────────────────
    def _setting(key: str, default: str = "true") -> str:
        obj = db.query(models.AppSetting).filter(models.AppSetting.key == key).first()
        return obj.value if obj else default

    cfg_transportadora  = _setting("check_transportadora")       == "true"
    cfg_nf_unicas       = _setting("check_nf_unicas")            == "true"
    cfg_produtos        = _setting("check_produtos_cadastrados")  == "true"

    # Expõe quais checks estão habilitados para o frontend renderizar corretamente
    checks_enabled = {
        "transportadora":       cfg_transportadora,
        "nf_unicas":            cfg_nf_unicas,
        "produtos_cadastrados": cfg_produtos,
    }

    # ── Checagens P6/P8/P10/P12 sobre a última sessão do dia ────────────────
    checks = {
        "transport":   None,   # None = desabilitado, True/False = resultado
        "separation":  False,
        "planning":    False,
        "stock":       None,   # antigo nome para NF únicas
        "all_ok":      False,
    }

    # "Última sessão" para as checagens: quando há unidade selecionada, não usar
    # PickingSession.unit_id (denormalizado — grava a unidade de quem fez o upload,
    # não a dos sellers de dentro do arquivo). Em vez disso, achar a sessão mais
    # recente que tenha pedido de algum seller REAL daquela unidade.
    #
    # ⚠️ Sessão de ENTRADA fica de fora (24/08/2026): ela não gera Separação nem
    # Expedição, então se a última sessão do dia fosse uma entrada, essas duas
    # checagens ficariam vermelhas para sempre, sem nada a fazer para resolver.
    saida_session_only = models.PickingSession.file_type != models.FileType.IMPORT

    if is_range:
        last_session = None
    elif unit_id:
        last_session_id = db.query(models.Order.session_id).join(
            models.PickingSession, models.PickingSession.id == models.Order.session_id
        ).filter(
            _session_created_on(d_from, d_to),
            saida_session_only,
            models.Order.status != models.OrderStatus.CANCELLED,
            models.Order.status != models.OrderStatus.INACTIVE,
            models.Order.seller_id.in_(sellers_in_unit),
        ).order_by(models.PickingSession.id.desc()).limit(1).scalar()
        last_session = (
            db.query(models.PickingSession).filter(models.PickingSession.id == last_session_id).first()
            if last_session_id else None
        )
    else:
        last_session = db.query(models.PickingSession).filter(
            _session_created_on(d_from, d_to),
            saida_session_only,
        ).order_by(models.PickingSession.id.desc()).first()

    if last_session:
        session_orders_filter = [models.Order.session_id == last_session.id]
        if unit_id:
            session_orders_filter.append(models.Order.seller_id.in_(sellers_in_unit))
        session_orders = db.query(models.Order).filter(*session_orders_filter).all()
        if session_orders:
            checks["separation"] = bool(last_session.check_separation)
            checks["planning"]   = bool(last_session.check_planning)

            if cfg_nf_unicas:
                keys = [o.danfe_key for o in session_orders if o.danfe_key]
                checks["stock"] = len(keys) == len(set(keys))

    # ── Checagem: Transportadora ─────────────────────────────────────────────
    # Antes: carregava todos os pedidos do dia e filtrava em Python (`not o.carrier`).
    # Agora: mesma condição (NULL ou string vazia) direto no banco — 1 contagem, e só
    # busca as linhas para exibir se houver alguma faltando.
    orders_no_carrier = []
    if cfg_transportadora and not is_range:
        no_carrier_filter = (models.Order.carrier == None) | (models.Order.carrier == "")
        missing_carrier_count = db.query(func.count(models.Order.id)).filter(
            *base_filter, no_carrier_filter,
        ).scalar() or 0
        checks["transport"] = missing_carrier_count == 0
        if missing_carrier_count > 0:
            orders_no_carrier = [
                {
                    "order_id": o.id,
                    "session_id": o.session_id,
                    "nf_number": o.nf_number,
                    "seller_name": o.seller.trade_name if o.seller else "?",
                    "seller_id": o.seller_id,
                    "customer_name": o.customer_name,
                }
                for o in db.query(models.Order).options(
                    joinedload(models.Order.seller)
                ).filter(*base_filter, no_carrier_filter).limit(30).all()
            ]
    checks["missing_carriers"] = orders_no_carrier[:30]

    # Agrega por sessão em memória (mesma lista já buscada acima, sem query
    # nova) — alimenta o aviso fixo do Dashboard ("Sessão #X sem transportadora").
    pending_by_session: dict = {}
    for o in orders_no_carrier:
        sid = o["session_id"]
        if sid is not None:
            pending_by_session[sid] = pending_by_session.get(sid, 0) + 1
    checks["pending_carrier_sessions"] = [
        {"session_id": sid, "count": cnt} for sid, cnt in pending_by_session.items()
    ]

    # ── Checagem: Produtos cadastrados ────────────────────────────────────────
    # Antes: 1 lazy-load de order.items por pedido + 1 query de Product por item
    # (chegou a 2.150 queries num dia de 644 pedidos, ~950ms). Agora: 2 queries
    # agrupadas — os pares (seller,sku) distintos do dia via JOIN+GROUP BY, e quais
    # desses pares já têm produto ativo cadastrado (1 IN por seller_ids + 1 IN por
    # skus, usa o índice uq_seller_sku). seller_name vem de sellers_rows (já
    # consultado acima), sem query extra.
    missing_products = []
    if cfg_produtos and not is_range:
        pairs_today = db.query(
            models.Order.seller_id,
            models.OrderItem.sku,
            func.min(models.OrderItem.product_name).label("product_name"),
        ).join(
            models.Order, models.Order.id == models.OrderItem.order_id
        ).filter(
            *base_filter,
        ).group_by(models.Order.seller_id, models.OrderItem.sku).all()

        if pairs_today:
            seller_ids_today = {p.seller_id for p in pairs_today}
            skus_today = {p.sku for p in pairs_today}
            existing_pairs = {
                (p.seller_id, p.sku)
                for p in db.query(models.Product.seller_id, models.Product.sku).filter(
                    models.Product.active == True,
                    models.Product.seller_id.in_(seller_ids_today),
                    models.Product.sku.in_(skus_today),
                ).all()
            }
            seller_name_by_id = {r.id: r.trade_name for r in sellers_rows}
            for p in sorted(pairs_today, key=lambda x: (x.seller_id, x.sku)):
                if (p.seller_id, p.sku) not in existing_pairs:
                    missing_products.append({
                        "sku": p.sku,
                        "product_name": p.product_name,
                        "seller_id": p.seller_id,
                        "seller_name": seller_name_by_id.get(p.seller_id, "?"),
                    })
        checks["products_registered"] = len(missing_products) == 0
    else:
        checks["products_registered"] = None  # desabilitado
    checks["missing_products"] = missing_products[:20]

    # ── all_ok: considera apenas checks habilitados ───────────────────────────
    enabled_results = [
        v for k, v in checks.items()
        if k in ("transport", "separation", "planning", "stock", "products_registered")
        and v is not None   # None = check desabilitado, não entra no cálculo
    ]
    checks["all_ok"] = all(enabled_results) if enabled_results else True
    checks["checks_enabled"] = checks_enabled
    if is_range:
        # Checagens só valem para um dia (decisão de 18/12/2026).
        checks.update({"transport": None, "separation": None, "planning": None,
                       "stock": None, "products_registered": None, "all_ok": True})

    # ── Sellers ativos SEM pedidos hoje ─────────────────────
    # Para gerente: só mostra os sellers que ele gerencia sem pedidos
    # Precisa respeitar o mesmo filtro de unidade usado em sellers_with_orders —
    # senão um seller de outra unidade sempre cai aqui como "sem pedidos", mesmo
    # tendo pedido hoje na unidade dele.
    sellers_query = db.query(models.Seller).filter(models.Seller.active == True)
    if manager_seller_ids:
        sellers_query = sellers_query.filter(models.Seller.id.in_(manager_seller_ids))
    if unit_id:
        sellers_query = sellers_query.filter(models.Seller.unit_id == unit_id)
    all_active_sellers = sellers_query.all()
    seller_ids_with_orders = {r["seller_id"] for r in sellers_with_orders}
    sellers_no_orders = [
        {"seller_id": s.id, "seller_name": s.trade_name}
        for s in all_active_sellers
        if s.id not in seller_ids_with_orders
    ]

    # ── Histórico de sessões/uploads do dia ──────────────────
    # Com período de mais de um dia a lista não é exibida (decisão de 18/12/2026).
    sessions_today_raw = [] if is_range else db.query(models.PickingSession).filter(
        *session_filter
    ).order_by(models.PickingSession.created_at.desc()).all()

    # Sellers distintos por sessão (com pedido ainda ativo, não cancelado) — antes
    # era 1 query por sessão listada, agora é 1 query agrupada para todas de uma vez.
    session_ids_today = [s.id for s in sessions_today_raw]
    sellers_by_session: dict[int, list] = {}
    if session_ids_today:
        for sid, seller_id, seller_name in db.query(
            models.Order.session_id, models.Seller.id, models.Seller.trade_name,
        ).join(
            models.Seller, models.Seller.id == models.Order.seller_id
        ).filter(
            models.Order.session_id.in_(session_ids_today),
            models.Order.status != models.OrderStatus.CANCELLED,
            models.Order.status != models.OrderStatus.INACTIVE,
        ).distinct().all():
            sellers_by_session.setdefault(sid, []).append((seller_id, seller_name))

    sessions_today_list = []
    for sess in sessions_today_raw:
        sess_sellers = sellers_by_session.get(sess.id, [])
        snames = [r[1] for r in sess_sellers]
        sellers_in_session = [{"seller_id": r[0], "seller_name": r[1]} for r in sess_sellers]

        # PDF: armazenado como caminho completo — pega só o nome do arquivo
        sep_pdf = os.path.basename(sess.separation_pdf) if sess.separation_pdf else None
        exp_pdf = os.path.basename(sess.expedition_pdf) if sess.expedition_pdf else None

        ft = sess.file_type.value if hasattr(sess.file_type, 'value') else str(sess.file_type)

        sessions_today_list.append({
            "session_id": sess.id,
            "source_file": sess.source_file,
            "total_orders": sess.total_orders,
            "created_at": sess.created_at.strftime("%H:%M") if sess.created_at else None,
            "seller_names": snames,
            "sellers_in_session": sellers_in_session,
            "file_type": ft,
            "separation_pdf": sep_pdf,
            "expedition_pdf": exp_pdf,
            "check_separation": bool(sess.separation_pdf or sess.check_separation),
            "check_planning": bool(sess.expedition_pdf or sess.check_planning),
        })

    # ── Agrupamento por operador ────────────────────────────────────────
    # Para cada operador que fez scans no dia, mostra total bipado e pedidos concluídos
    operator_rows = db.query(
        models.User.id,
        models.User.name,
        func.count(models.ScanningLog.id).label("scans"),
        func.count(models.ScanningLog.order_id.distinct()).label("orders_touched"),
    ).outerjoin(
        models.ScanningLog,
        (models.ScanningLog.operator_id == models.User.id) &
        (_scan_on(d_from, d_to)),
    ).filter(
        models.User.role == "operator",
        models.User.active == True,
    ).group_by(models.User.id, models.User.name).all()

    # Pedidos concluídos por operador — antes carregava todos os logs do dia na
    # memória e contava em Python (45,6ms no dia de pico); agora é 1 query agrupada
    # com COUNT(DISTINCT order_id), equivalente ao set() que o código montava.
    completed_rows = db.query(
        models.ScanningLog.operator_id,
        func.count(models.ScanningLog.order_id.distinct()).label("cnt"),
    ).join(
        models.Order, models.Order.id == models.ScanningLog.order_id
    ).filter(
        _scan_on(d_from, d_to),
        models.Order.status.in_([models.OrderStatus.COMPLETED, models.OrderStatus.INTERRUPTED]),
        *([models.Order.unit_id == unit_id] if unit_id else []),
    ).group_by(models.ScanningLog.operator_id).all()
    completed_by_op_count = {r.operator_id: r.cnt for r in completed_rows}

    operators_summary = []
    for r in operator_rows:
        ops = {
            "operator_id":   r.id,
            "operator_name": r.name,
            "scans":         int(r.scans or 0),
            "orders_touched": int(r.orders_touched or 0),
            "orders_completed": completed_by_op_count.get(r.id, 0),
        }
        operators_summary.append(ops)

    # Pedidos sem operador associado (nunca foram bipados)
    orders_no_scan = db.query(func.count(models.Order.id)).filter(
        *base_filter,
        ~models.Order.id.in_(
            db.query(models.ScanningLog.order_id).filter(
                _scan_on(d_from, d_to)
            )
        ),
    ).scalar() or 0

    operators_summary.sort(key=lambda x: x["scans"], reverse=True)

    return schemas.DashboardStats(
        today=target,
        date_from=d_from,
        date_to=d_to,
        is_range=is_range,
        total_orders_today=total,
        orders_completed=completed,
        orders_pending=pending,
        orders_scanning=scanning,
        completion_rate=completion_rate,
        active_sessions=active_sessions,
        units_summary=units_summary,
        sellers_with_orders=sellers_with_orders,
        sellers_no_orders=sellers_no_orders,
        sessions_today=sessions_today_list,
        recent_scans=recent_scans,
        alerts=alerts,
        checks=checks,
        operators_summary=operators_summary,
        orders_no_operator=orders_no_scan,
    )


# ─── Portal do seller ────────────────────────────────────────────

@router.get("/seller", response_model=schemas.SellerDashboard)
def seller_dashboard(
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Cockpit do seller. Filtra pedidos pelo dia do upload (imported_at).
    Aceita range de datas (date_from / date_to). Default = hoje.
    """
    from fastapi import HTTPException
    user_role = current_user.role.value if hasattr(current_user.role, 'value') else current_user.role
    if user_role not in ["client", "admin"]:
        raise HTTPException(status_code=403, detail="Acesso negado")

    seller_id = current_user.seller_id
    if not seller_id and user_role != "admin":
        raise HTTPException(status_code=400, detail="Usuário sem seller associado")

    today = today_brasilia()
    start = date_from or today
    end   = date_to   or today

    seller = db.query(models.Seller).filter(models.Seller.id == seller_id).first()

    # Filtra pelo range de datas de upload (imported_at), excluindo cancelados
    base_filter = [
        func.date(models.Order.imported_at) >= start,
        func.date(models.Order.imported_at) <= end,
        models.Order.status != models.OrderStatus.CANCELLED,
        models.Order.status != models.OrderStatus.INACTIVE,
    ]
    if seller_id:
        base_filter.append(models.Order.seller_id == seller_id)

    total = db.query(func.count(models.Order.id)).filter(*base_filter).scalar() or 0
    completed = db.query(func.count(models.Order.id)).filter(
        *base_filter, models.Order.status == models.OrderStatus.COMPLETED,
    ).scalar() or 0
    interrupted = db.query(func.count(models.Order.id)).filter(
        *base_filter, models.Order.status == models.OrderStatus.INTERRUPTED,
    ).scalar() or 0
    # 18/11/2026: interrompida conta como FEITA no Portal: "Concluídos" já inclui
    # as interrompidas (o número de interrompidas na tela é só informativo) e
    # "Em separação" = tudo que sobra (inclui NF em bipagem). Antes "Pendentes"
    # era total - concluídos e somava as interrompidas.
    completed = completed + interrupted
    pending = total - completed
    completion_rate = round((completed / total * 100) if total > 0 else 0, 1)

    # 17/09/2026: SEM limite — um `limit(500)` fixo aqui escondia a maioria dos
    # pedidos de sellers grandes (Feel MG: 2-3 mil pedidos no período) e, pior,
    # o corte era instável (sem `id` de desempate, pedidos importados no mesmo
    # instante entravam/saíam da amostra entre uma consulta e outra — mesma
    # armadilha do "Manuseios mostrava só parte do período" de 31/08/2026). O
    # frontend agora pagina a renderização (carrega mais ao rolar), então a
    # lista pode vir inteira.
    recent_orders = db.query(models.Order).filter(
        *base_filter
    ).order_by(models.Order.imported_at.desc(), models.Order.id.desc()).all()

    # Canceladas visiveis no Portal (18/12/2026): so a NF cancelada que NAO tem
    # outra copia ativa (mesmo seller + numero) — a copia de upload duplicado
    # continua escondida. Fora dos KPIs (total/concluidos/em separacao) de proposito.
    cancel_filter = [
        func.date(models.Order.imported_at) >= start,
        func.date(models.Order.imported_at) <= end,
        models.Order.status == models.OrderStatus.CANCELLED,
    ]
    if seller_id:
        cancel_filter.append(models.Order.seller_id == seller_id)
    cancelled_orders = db.query(models.Order).filter(*cancel_filter).all()
    if cancelled_orders:
        active_keys = set(
            db.query(models.Order.seller_id, models.Order.nf_number).filter(
                models.Order.nf_number.in_({o.nf_number for o in cancelled_orders}),
                models.Order.seller_id.in_({o.seller_id for o in cancelled_orders}),
                models.Order.status.notin_([models.OrderStatus.CANCELLED, models.OrderStatus.INACTIVE]),
            ).all()
        )
        cancelled_orders = [o for o in cancelled_orders if (o.seller_id, o.nf_number) not in active_keys]
        if cancelled_orders:
            recent_orders = sorted(
                recent_orders + cancelled_orders,
                key=lambda o: (o.imported_at or datetime.min, o.id), reverse=True,
            )

    # items_count em consulta agrupada — 1 query pro lote inteiro, não 1 lazy-load
    # de `order.items` por pedido (o mesmo N+1 já corrigido em 01-02/08/2026 no
    # dashboard master; sem isso, tirar o limit(500) tornaria a tela pesada pra
    # sellers grandes).
    items_count_map = dict(
        db.query(models.OrderItem.order_id, func.count(models.OrderItem.id))
        .join(models.Order, models.Order.id == models.OrderItem.order_id)
        .filter(models.Order.id.in_([o.id for o in recent_orders]))
        .group_by(models.OrderItem.order_id)
        .all()
    )

    # Motivo da interrupção (15/10/2026): só das NFs interrompidas, só de
    # interrupções a partir de 16/10/2026, numa consulta agrupada. As anteriores
    # não tinham motivo obrigatório e ficam em branco no Portal.
    from .scanning import interrupt_reasons_for
    interrupted_ids = [
        o.id for o in recent_orders
        if (o.status.value if hasattr(o.status, 'value') else o.status) == "interrupted"
    ]
    interrupt_reason_map = interrupt_reasons_for(db, interrupted_ids)

    # SKU sem leitura de codigo de barras: NF concluida pela regra (closed_order)
    # ganha asterisco + motivo. Uma consulta agrupada; NF interrompida e depois
    # forcada a concluir NAO tem closed_order, entao nao ganha asterisco.
    completed_ids = [
        o.id for o in recent_orders
        if (o.status.value if hasattr(o.status, 'value') else o.status) == "completed"
    ]
    asterisk_ids = set()
    if completed_ids:
        asterisk_ids = {
            r[0] for r in db.query(models.UnscannedSkuEvent.order_id).filter(
                models.UnscannedSkuEvent.order_id.in_(completed_ids),
                models.UnscannedSkuEvent.closed_order == True,  # noqa: E712
            ).distinct().all()
        }
        for oid, msg in interrupt_reasons_for(db, list(asterisk_ids)).items():
            interrupt_reason_map[oid] = msg

    orders_list = [
        {
            "id": o.id,
            "unscanned_asterisk": o.id in asterisk_ids,
            "nf_number": o.nf_number,
            "customer_name": o.customer_name,
            "carrier": o.carrier,
            "order_date": str(o.order_date) if o.order_date else None,
            "imported_at": o.imported_at.isoformat() if o.imported_at else None,
            # Hora Bipagem (17/12/2026) — vazio = traço na tela.
            "completed_at": o.completed_at.isoformat() if o.completed_at else None,
            "status": o.status.value if hasattr(o.status, 'value') else o.status,
            "items_count": items_count_map.get(o.id, 0),
            "interrupt_reason": interrupt_reason_map.get(o.id),
        }
        for o in recent_orders
    ]

    low_stock = db.query(models.StockPosition).filter(
        models.StockPosition.seller_id == seller_id,
        models.StockPosition.current_stock <= 10,
        models.StockPosition.current_stock > 0,
    ).limit(10).all() if seller_id else []

    stock_alerts = [
        {
            "sku": p.sku,
            "product_name": p.product_name,
            "current_stock": p.current_stock,
        }
        for p in low_stock
    ]

    return {
        "seller_id": seller_id or 0,
        "seller_name": seller.trade_name if seller else "Seller",
        "date_from": start,
        "date_to": end,
        "total_orders": total,
        "orders_completed": completed,
        "orders_pending": pending,
        "completion_rate": completion_rate,
        "recent_orders": orders_list,
        "stock_alerts": stock_alerts,
    }


# ═══════════════════════════════════════════════════════════════════════════
# ABA "DASHBOARD" DO PORTAL DO SELLER (09/09/2026)
# ═══════════════════════════════════════════════════════════════════════════
#
# Escopo SEMPRE pelo seller do token (current_user.seller_id). Não existe
# parâmetro seller_id nestas rotas — um seller não consulta o de outro. Só o
# role `client` (e `admin`, para conferência) passa; sem seller vinculado = 400.
#
# NÃO é faturamento: a contagem de pedidos/NFs é o total do período, sem
# classificação B2C/B2B e sem os overrides manuais de fechamento.

_PORTAL_DASH_ROLES = ("client", "admin")

# saídas de estoque tolerando rótulos legados (IN/OUT vs Entrada/Saída).
# CAST obrigatório: movement_type é ENUM nativo no PostgreSQL.
_OUT_LABELS_SQL = "UPPER(CAST(movement_type AS VARCHAR)) IN ('OUT','S','SAIDA','SAÍDA')"


def _portal_seller_id(current_user: models.User) -> int:
    role = current_user.role.value if hasattr(current_user.role, "value") else current_user.role
    if role not in _PORTAL_DASH_ROLES:
        raise HTTPException(status_code=403, detail="Acesso negado")
    if not current_user.seller_id:
        raise HTTPException(status_code=400, detail="Usuário sem seller associado")
    return current_user.seller_id


@router.get("/seller/analytics", response_model=schemas.SellerAnalytics)
def seller_dashboard_analytics(
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Blocos da aba Dashboard do portal. Só o bloco de status (`today`) segue o
    período escolhido (`date_from`/`date_to`, default = hoje); os demais têm
    janelas fixas:
      - status dos pedidos do período (default: hoje)
      - pedidos por dia (últimos 30 dias)
      - NFs por mês (últimos 12 meses)
      - resumo de estoque + SKUs prestes a romper (previsão <= 15 dias)
    """
    seller_id = _portal_seller_id(current_user)
    from ..services.stock_manager import get_stock_report, compute_forecast_status

    today = today_brasilia()
    S = models.OrderStatus
    excl = (
        models.Order.status != S.CANCELLED,
        models.Order.status != S.INACTIVE,
    )

    # ── Período: contagem por status (default = hoje) ───────────────────
    period_from = date_from or today
    period_to = date_to or today
    if period_from > period_to:
        period_from, period_to = period_to, period_from
    today_rows = dict(
        db.query(models.Order.status, func.count(models.Order.id))
        .filter(
            models.Order.seller_id == seller_id,
            func.date(models.Order.imported_at) >= period_from,
            func.date(models.Order.imported_at) <= period_to,
            *excl,
        )
        .group_by(models.Order.status)
        .all()
    )
    today_total          = sum(today_rows.values())
    today_completed      = today_rows.get(S.COMPLETED, 0)
    today_interrupted    = today_rows.get(S.INTERRUPTED, 0)
    # 18/11/2026: "Em separação" única (antes eram "Em preparação" = bipando e
    # "Pendentes"). Os três grupos não se sobrepõem: soma = total.
    # Interrompida conta como concluída (today_interrupted segue só informativo).
    today_completed      = today_completed + today_interrupted
    today_pending        = today_total - today_completed

    # ── Uma varredura de ~370 dias monta os dois buckets ────────────────
    day_from = today - timedelta(days=370)
    per_day_rows = (
        db.query(func.date(models.Order.imported_at), func.count(models.Order.id))
        .filter(
            models.Order.seller_id == seller_id,
            func.date(models.Order.imported_at) >= day_from,
            *excl,
        )
        .group_by(func.date(models.Order.imported_at))
        .all()
    )

    def _as_date(v):
        if isinstance(v, str):
            return date.fromisoformat(v[:10])
        return v

    per_day = {}
    for k, v in per_day_rows:
        if k is None:
            continue
        per_day[_as_date(k)] = int(v or 0)

    orders_per_day = [
        {"date": (today - timedelta(days=i)).isoformat(),
         "count": per_day.get(today - timedelta(days=i), 0)}
        for i in range(29, -1, -1)
    ]

    # 12 meses (mês corrente inclusive), do mais antigo para o mais recente
    months = []
    y, m = today.year, today.month
    for _ in range(12):
        months.append((y, m))
        m -= 1
        if m == 0:
            m, y = 12, y - 1
    months.reverse()
    month_totals = {ym: 0 for ym in months}
    for d, c in per_day.items():
        if (d.year, d.month) in month_totals:
            month_totals[(d.year, d.month)] += c
    nfs_per_month = [
        {"month": f"{yy:04d}-{mm:02d}", "count": month_totals[(yy, mm)]}
        for (yy, mm) in months
    ]

    # ── Estoque ─────────────────────────────────────────────────────────
    # Classificação por GIRO (dias de cobertura), a mesma de compute_forecast_status
    # usada na coluna "Status" da tela de Estoque — não por quantidade absoluta.
    # Ver CLAUDE.md "Alto/Médio/Baixo têm um critério só" (17/09/2026).
    report = get_stock_report(seller_id, db)
    summary = {
        "alto": 0, "medio": 0, "baixo": 0, "sem_saida": 0, "ruptura": 0,
        "total_skus": len(report),
    }
    rupture = []
    for r in report:
        cur = r.get("current_stock") or 0
        status, _ = compute_forecast_status(cur, r.get("avg_daily_sales_60d") or 0)
        if status == "Sem Produto":
            summary["ruptura"] += 1
        elif status == "Sem Saídas 60d":
            summary["sem_saida"] += 1
        elif status == "Baixo":
            summary["baixo"] += 1
        elif status == "Médio":
            summary["medio"] += 1
        else:
            summary["alto"] += 1
        dp = r.get("days_projection")
        if cur > 0 and dp is not None and dp <= 15:
            rupture.append({
                "sku": r.get("sku"),
                "product_name": r.get("product_name"),
                "current_stock": cur,
                "days_remaining": dp,
            })
    rupture.sort(key=lambda x: x["days_remaining"])

    return {
        "seller_id": seller_id,
        "today": {
            "date": today.isoformat(),
            "date_from": period_from.isoformat(),
            "date_to": period_to.isoformat(),
            "total": today_total,
            "completed": today_completed,
            "interrupted": today_interrupted,
            "pending": today_pending,
        },
        "orders_per_day": orders_per_day,
        "nfs_per_month": nfs_per_month,
        "stock_summary": summary,
        "rupture_soon": rupture[:25],
    }


@router.get("/seller/top-skus", response_model=schemas.SellerTopSkus)
def seller_dashboard_top_skus(
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    limit: int = Query(10, ge=1, le=50),
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """SKUs mais vendidos (saídas de estoque) do seller no período. Default = últimos 30 dias."""
    seller_id = _portal_seller_id(current_user)

    end = date_to or today_brasilia()
    start = date_from or (end - timedelta(days=30))
    if start > end:
        start, end = end, start

    # SKU descontinuado (13/09/2026) some do "Mais Vendidos" — mesmo recorte
    # de resumo do get_stock_report, aplicado aqui via NOT EXISTS porque esta
    # consulta é direta em stock_movements, sem passar por aquela função.
    rows = db.execute(
        text(f"""
            SELECT sku, SUM(quantity) AS total
            FROM stock_movements m
            WHERE m.seller_id = :sid
              AND {_OUT_LABELS_SQL.replace('movement_type', 'm.movement_type')}
              AND m.movement_date >= :start
              AND m.movement_date <= :end
              AND NOT EXISTS (
                    SELECT 1 FROM discontinued_skus d
                     WHERE d.seller_id = m.seller_id AND d.sku = m.sku
              )
            GROUP BY m.sku
            ORDER BY total DESC
            LIMIT :lim
        """),
        {"sid": seller_id, "start": str(start), "end": str(end), "lim": limit},
    ).fetchall()

    skus = [r.sku for r in rows]
    names = {}
    if skus:
        names = {
            p.sku: p.name
            for p in db.query(models.Product).filter(
                models.Product.seller_id == seller_id,
                models.Product.sku.in_(skus),
                models.Product.active == True,
            ).all()
        }

    return {
        "seller_id": seller_id,
        "date_from": start,
        "date_to": end,
        "limit": limit,
        "rows": [
            {"sku": r.sku, "product_name": names.get(r.sku, r.sku), "total_out": int(r.total or 0)}
            for r in rows
        ],
    }
