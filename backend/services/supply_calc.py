"""
WMS Kiwkiw - Cálculo de saldo estimado de Insumos do Cliente (13/09/2026)

Insumo = material sem código de barras que o seller manda pra Kiwkiw usar no
próprio pedido (adesivo, cartão, caixa própria...). Não dá pra bipar, então
isso NUNCA toca em stock_movements/stock_positions — é só um saldo ESTIMADO,
calculado por regra, pra informar o seller. Ver o aviso fixo na tela do Portal.

saldo_estimado = Σ entradas (quantity, sempre, indepentende de data) -
                  Σ consumo estimado (pedidos de saída, a partir de
                  `count_from_date` do insumo, aplicando cada regra ativa).
"""

from datetime import date as _date

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from .. import models


def _saida_query(db: Session, seller_id: int, count_from_date):
    """Pedidos de saída não cancelados do seller, a partir da data."""
    return db.query(models.Order).filter(
        models.Order.seller_id == seller_id,
        models.Order.status != models.OrderStatus.CANCELLED,
        or_(models.Order.file_type.is_(None),
            models.Order.file_type != models.FileType.IMPORT),
        models.Order.imported_at >= count_from_date,
    )


_RULE_DESC = {
    models.SupplyRuleType.PER_ORDER: lambda r: "todo pedido",
    models.SupplyRuleType.BOX_OCCURRENCE: lambda r: f'caixa "{r.box_key}"',
    models.SupplyRuleType.SKU_OCCURRENCE: lambda r: f'SKU "{r.sku}" no pedido',
    models.SupplyRuleType.SKU_QUANTITY: lambda r: f'SKU "{r.sku}" (por unidade)',
    models.SupplyRuleType.SUPPLY_OCCURRENCE: lambda r: f'insumo "{r.source_supply.name}"' if r.source_supply else "insumo removido",
}


def _direct_consumo_rows(db: Session, seller_id: int, rule: models.ClientSupplyRule, count_from_date) -> list[dict]:
    """
    Uma linha por PEDIDO que a regra alcançou, com a quantidade consumida
    naquele pedido — para as regras que consultam pedido diretamente
    (tudo, exceto SUPPLY_OCCURRENCE, que é resolvida em `_supply_consumo_rows`).

    ⚠️ PER_ORDER e BOX_OCCURRENCE geram 1 linha por pedido de saída do período
    inteiro — pode ser bastante linha num seller de alto volume. Aceito por
    ora (mesma decisão de "não paginar por enquanto" do Portal/Movimentações);
    se um seller reclamar de lentidão aqui, é o primeiro lugar a olhar.
    """
    base = _saida_query(db, seller_id, count_from_date)
    cols = (models.Order.id, models.Order.nf_number, models.Order.order_date, models.Order.imported_at)
    desc = _RULE_DESC[rule.rule_type](rule)

    if rule.rule_type == models.SupplyRuleType.PER_ORDER:
        rows = base.with_entities(*cols).all()
        qty = int(rule.quantity or 0)
        return [{"order_id": r[0], "nf_number": r[1], "order_date": r[2], "imported_at": r[3],
                  "quantity": qty, "rule_desc": desc} for r in rows]

    if rule.rule_type == models.SupplyRuleType.BOX_OCCURRENCE:
        # normaliza_box não é aplicado aqui de propósito: desde que a caixa só
        # é escolhida pelos botões/dropdown canônicos, box_used já grava a
        # chave exata.
        # 02/12/2026: consome por CAIXA registrada (2× Própria M = 2 × quantidade).
        # NF antiga/com 1 caixa e sem linhas em order_boxes vale por box_used.
        has_rows = db.query(models.OrderBox.id).filter(
            models.OrderBox.order_id == models.Order.id).exists()
        legacy = (base.filter(models.Order.box_used == rule.box_key, ~has_rows)
                  .with_entities(*cols).all())
        multi = (base.join(models.OrderBox, models.OrderBox.order_id == models.Order.id)
                 .filter(models.OrderBox.box_key == rule.box_key)
                 .with_entities(*cols).all())
        per_order: dict = {}
        for r in legacy:
            per_order[r[0]] = [r, 1]
        for r in multi:
            if r[0] in per_order:
                per_order[r[0]][1] += 1
            else:
                per_order[r[0]] = [r, 1]
        qty = int(rule.quantity or 0)
        return [{"order_id": r[0], "nf_number": r[1], "order_date": r[2], "imported_at": r[3],
                  "quantity": qty * n, "rule_desc": desc} for r, n in per_order.values()]

    if not rule.sku:
        return []

    if rule.rule_type == models.SupplyRuleType.SKU_OCCURRENCE:
        rows = (
            base.join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
            .filter(models.OrderItem.sku == rule.sku)
            .with_entities(*cols)
            .distinct()
            .all()
        )
        qty = int(rule.quantity or 0)
        return [{"order_id": r[0], "nf_number": r[1], "order_date": r[2], "imported_at": r[3],
                  "quantity": qty, "rule_desc": desc} for r in rows]

    if rule.rule_type == models.SupplyRuleType.SKU_QUANTITY:
        rows = (
            base.join(models.OrderItem, models.OrderItem.order_id == models.Order.id)
            .filter(models.OrderItem.sku == rule.sku)
            .with_entities(*cols, func.sum(models.OrderItem.quantity))
            .group_by(*cols)
            .all()
        )
        mult = int(rule.quantity or 0)
        return [{"order_id": r[0], "nf_number": r[1], "order_date": r[2], "imported_at": r[3],
                  "quantity": int(r[4] or 0) * mult, "rule_desc": desc} for r in rows]

    return []


def _supply_consumo_rows(db: Session, supply: models.ClientSupply, visited: frozenset) -> list[dict]:
    """
    Consumo (pedido a pedido) de UM insumo, somando TODAS as regras ativas
    dele — inclusive regras SUPPLY_OCCURRENCE, que buscam recursivamente o
    consumo de outro insumo (permite encadear: A -> B -> C).

    `visited` é o caminho de insumos já percorrido nesta cadeia — proteção
    redundante contra ciclo (a trava de verdade é na criação da regra, ver
    `_assert_no_supply_cycle` em routers/client_supplies.py; isto aqui só
    evita loop infinito se algum dado escapar dessa checagem).
    """
    if supply.id in visited:
        return []
    visited = visited | {supply.id}

    out: list[dict] = []
    for r in supply.rules:
        if not r.active:
            continue
        if r.rule_type == models.SupplyRuleType.SUPPLY_OCCURRENCE:
            if not r.source_supply or not r.source_supply.active:
                continue
            mult = int(r.quantity or 0)
            desc = _RULE_DESC[r.rule_type](r)
            for row in _supply_consumo_rows(db, r.source_supply, visited):
                row_date = row["imported_at"].date() if row["imported_at"] else row["order_date"]
                if row_date is not None and row_date < supply.count_from_date:
                    continue
                out.append({**row, "quantity": row["quantity"] * mult, "rule_desc": desc})
        else:
            out.extend(_direct_consumo_rows(db, supply.seller_id, r, supply.count_from_date))
    return out


def _data_consumo(row: dict):
    """Data que conta no período (filtro do Resumo e extrato): a da importação (25/10/2026)."""
    if row["imported_at"]:
        return row["imported_at"].date()
    return row["order_date"]


def _no_periodo(d, de, ate) -> bool:
    """True se `d` cai dentro de [de, ate]. Limite None não restringe."""
    if de and (d is None or d < de):
        return False
    if ate and (d is None or d > ate):
        return False
    return True


def compute_balance(db: Session, supply: models.ClientSupply, de=None, ate=None) -> dict:
    """
    {total_entradas, consumo_estimado, saldo_estimado} de um insumo — sempre o
    saldo REAL de todo o período. Com `de`/`ate`, acrescenta
    {entradas_periodo, consumo_periodo}: só o movimento dentro do intervalo.
    O período nunca altera o saldo.
    """
    total_entradas = sum(
        e.quantity for e in supply.entries if e.active
    )
    rows = _supply_consumo_rows(db, supply, frozenset())
    consumo = sum(row["quantity"] for row in rows)
    entradas_periodo = sum(
        e.quantity for e in supply.entries if e.active and _no_periodo(e.entry_date, de, ate)
    )
    consumo_periodo = sum(
        row["quantity"] for row in rows if _no_periodo(_data_consumo(row), de, ate)
    )
    return {
        "total_entradas": total_entradas,
        "consumo_estimado": consumo,
        "saldo_estimado": total_entradas - consumo,
        "entradas_periodo": entradas_periodo,
        "consumo_periodo": consumo_periodo,
    }


def list_movements(db: Session, seller_id: int) -> list[dict]:
    """
    Extrato combinado de TODOS os insumos do seller: entradas (inclusive
    ajustes de Balanço) + consumo estimado por pedido. Alimenta a sub-aba
    "Movimentos" — mesmo espírito da Movimentações de Estoque, mas isto NUNCA
    é `stock_movements`.
    """
    supplies = (
        db.query(models.ClientSupply)
        .filter(models.ClientSupply.seller_id == seller_id, models.ClientSupply.active == True)  # noqa: E712
        .all()
    )
    # Apelido das caixas próprias (14/12/2026) — só na exibição. O extrato é
    # histórico e não é zerado quando a caixa é desligada.
    from .seller_boxes import labels_of, own_boxes
    labels = labels_of(own_boxes(db, seller_id))
    desc_label = {}
    for k, lb in labels.items():
        desc_label[f'caixa "{k}"'] = f'caixa "{lb}"'
        desc_label[f'insumo "{k}"'] = f'insumo "{lb}"'

    out: list[dict] = []
    for s in supplies:
        s_name = labels.get(s.box_key, s.name) if s.locked else s.name
        for e in s.entries:
            if not e.active:
                continue
            note = e.note or None
            if e.is_balance:
                note = f"Balanço — saldo ajustado. {e.note}".strip() if e.note else "Balanço — saldo ajustado."
            out.append({
                "movement_date": e.entry_date, "type": "balanco" if e.is_balance else "entrada",
                "supply_id": s.id, "supply_name": s_name,
                "quantity": e.quantity, "note": note, "nf_number": None, "rule_desc": None,
            })
        for row in _supply_consumo_rows(db, s, frozenset()):
            out.append({
                "movement_date": _data_consumo(row),
                "type": "consumo", "supply_id": s.id, "supply_name": s_name,
                "quantity": row["quantity"], "note": None,
                "nf_number": row["nf_number"], "rule_desc": desc_label.get(row["rule_desc"], row["rule_desc"]),
            })
    out.sort(key=lambda m: m["movement_date"] or _date.min, reverse=True)
    return out


# ── caixas próprias travadas ─────────────────────────────────────────────────

from .billing_calc import PROPRIO_BOXES  # noqa: E402


def ensure_locked_box_supplies(db: Session, seller_id: int, today) -> None:
    """
    Garante que o seller tenha os 4 insumos travados de caixa própria.
    Idempotente — chamada sempre que a aba Insumos é aberta. Nunca sobrescreve
    o que já existe (o seller pode ter mudado a data de início dele).
    """
    existentes = {
        s.box_key for s in db.query(models.ClientSupply).filter(
            models.ClientSupply.seller_id == seller_id,
            models.ClientSupply.locked == True,  # noqa: E712
        ).all()
    }
    faltando = [b for b in PROPRIO_BOXES if b not in existentes]
    if not faltando:
        return
    for box_key in faltando:
        supply = models.ClientSupply(
            seller_id=seller_id,
            name=box_key,
            count_from_date=today,
            locked=True,
            box_key=box_key,
            active=True,
        )
        db.add(supply)
        db.flush()
        db.add(models.ClientSupplyRule(
            supply_id=supply.id,
            rule_type=models.SupplyRuleType.BOX_OCCURRENCE,
            box_key=box_key,
            quantity=1,
            active=True,
        ))
    db.commit()
