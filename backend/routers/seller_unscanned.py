"""
Portal do seller - aba "SKUs nao bipados" (Dez/2026).

Somente leitura. client: so o proprio seller (id do token, nunca por parametro).
admin: le com ?seller_id=. manager/operator: 403. Seller inativo: 404.
Alimentada por unscanned_sku_events (gravada em POST /scanning/interrupt).
"""
from datetime import date, datetime, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from .. import models
from ..auth import get_current_user
from ..database import get_db
from ..timezone_utils import today_brasilia, end_of_day

router = APIRouter(prefix="/seller-unscanned", tags=["SKUs nao bipados"])

FLOOR_DATE = date(2026, 11, 3)
KINDS = ("SEM_LEITURA", "SEM_CODIGO")
DETAIL_MAX = 5000


def _scope(current_user, seller_id_param, db) -> int:
    role = current_user.role.value if hasattr(current_user.role, "value") else current_user.role
    if role == "client":
        sid = current_user.seller_id
        if not sid:
            raise HTTPException(status_code=400, detail="Usuário sem seller associado")
    elif role == "admin":
        sid = seller_id_param
        if not sid:
            raise HTTPException(status_code=400, detail="Informe seller_id")
    else:
        raise HTTPException(status_code=403, detail="Acesso negado")
    seller = db.query(models.Seller).filter(models.Seller.id == sid).first()
    if not seller or not seller.active:
        raise HTTPException(status_code=404, detail="Seller não encontrado")
    return sid


def _period(date_from, date_to, kind):
    end = date_to or today_brasilia()
    start = date_from or (end - timedelta(days=6))
    if start < FLOOR_DATE:
        start = FLOOR_DATE
    if kind and kind not in KINDS:
        raise HTTPException(status_code=400, detail="Tipo inválido")
    return datetime.combine(start, datetime.min.time()), end_of_day(end)


def _base_filters(sid, t0, t1, kind, db):
    E = models.UnscannedSkuEvent
    disc = db.query(models.DiscontinuedSku.sku).filter(models.DiscontinuedSku.seller_id == sid)
    f = [
        E.seller_id == sid,
        E.created_at >= t0,
        E.created_at <= t1,
        E.sku.notin_(disc),
        models.Order.status.notin_([models.OrderStatus.CANCELLED, models.OrderStatus.INACTIVE]),
    ]
    if kind:
        f.append(E.kind == kind)
    return f


@router.get("/summary")
def summary(
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    kind: Optional[str] = None,
    seller_id: Optional[int] = None,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _scope(current_user, seller_id, db)
    t0, t1 = _period(date_from, date_to, kind)
    E = models.UnscannedSkuEvent
    agg = {
        sku: (int(n), int(u or 0))
        for sku, n, u in db.query(
            E.sku, func.count(func.distinct(E.order_id)), func.sum(E.qty_unscanned)
        ).join(models.Order, models.Order.id == E.order_id)
        .filter(*_base_filters(sid, t0, t1, kind, db))
        .group_by(E.sku).all()
    }
    disc = db.query(models.DiscontinuedSku.sku).filter(models.DiscontinuedSku.seller_id == sid)
    prods = db.query(models.Product.sku, models.Product.name).filter(
        models.Product.seller_id == sid,
        models.Product.active == True,  # noqa: E712
        models.Product.sku.notin_(disc),
    ).order_by(models.Product.sku).all()
    rows = [
        {"sku": s, "product_name": n or s, "nfs": agg.get(s, (0, 0))[0], "unidades": agg.get(s, (0, 0))[1]}
        for s, n in prods
    ]
    return {"rows": rows, "date_from": t0.date().isoformat(), "date_to": t1.date().isoformat()}


@router.get("/detail")
def detail(
    date_from: Optional[date] = None,
    date_to: Optional[date] = None,
    kind: Optional[str] = None,
    seller_id: Optional[int] = None,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _scope(current_user, seller_id, db)
    t0, t1 = _period(date_from, date_to, kind)
    E = models.UnscannedSkuEvent
    q = (
        db.query(E, models.Order.nf_number, models.Order.status)
        .join(models.Order, models.Order.id == E.order_id)
        .filter(*_base_filters(sid, t0, t1, kind, db))
    )
    total = q.count()
    rows = q.order_by(E.created_at.desc(), E.id.desc()).limit(DETAIL_MAX).all()
    names = dict(
        db.query(models.Product.sku, models.Product.name).filter(models.Product.seller_id == sid).all()
    )
    out = []
    for e, nf, st in rows:
        stv = st.value if hasattr(st, "value") else st
        out.append({
            "id": e.id,
            "nf_number": nf,
            "date": e.created_at.isoformat() if e.created_at else None,
            "sku": e.sku,
            "product_name": names.get(e.sku) or e.sku,
            "kind": e.kind,
            "qty_expected": e.qty_expected,
            "qty_scanned": e.qty_scanned,
            "qty_unscanned": e.qty_unscanned,
            "order_status": "Concluída" if stv == "completed" else "Interrompida" if stv == "interrupted" else stv,
        })
    return {"rows": out, "total": total, "truncated": total > len(out)}
