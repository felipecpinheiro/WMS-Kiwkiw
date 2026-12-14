"""
WMS Kiwkiw - Router de Insumos do Cliente (13/09/2026)

Insumo = material sem código de barras (adesivo, cartão, caixa própria...) que
o seller manda pra Kiwkiw usar no próprio pedido. Não dá pra bipar, então isso
NUNCA sensibiliza estoque nem faturamento — é um saldo ESTIMADO
(entradas - consumo calculado por regra), gerenciado pelo PRÓPRIO seller no
Portal (role=client). Ver cálculo em services/supply_calc.py.

Acesso:
  * client -> só o próprio seller_id (via `_supply_seller_id`), pode criar/
    editar/apagar insumo, entrada e regra livremente.
  * admin  -> só leitura, passando `?seller_id=` (suporte).
  * Ninguém mais (manager/operator) mexe aqui — decisão do dono do sistema.

Os 4 insumos das caixas próprias (ver PROPRIO_BOXES) nascem TRAVADOS
(`locked=True`): nome e regra fixos, a API recusa qualquer alteração de nome,
regra ou exclusão — só as entradas (quantidade/data) continuam livres. Mesmo a
tela escondendo os botões, o servidor revalida (mesma lógica de Devoluções:
não confiar só na tela).
"""

from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session, joinedload

from ..database import get_db
from ..auth import get_current_user
from ..timezone_utils import today_brasilia
from .. import models, schemas
from ..services import seller_boxes, supply_calc
from ..services.billing_calc import CANONICAL_BOXES

router = APIRouter(prefix="/client-supplies", tags=["Insumos do Cliente"])

# 23/09/2026: BOX_OCCURRENCE (por caixa usada, qualquer uma das 16 canônicas)
# e SUPPLY_OCCURRENCE (por consumo de outro insumo do próprio seller, com
# encadeamento) passaram a ser configuráveis pelo próprio seller — antes só
# existiam pelos 4 insumos travados de caixa própria (que continuam usando
# BOX_OCCURRENCE por baixo, mas travados via `locked`).
_RULE_TYPES_SELLER = {"PER_ORDER", "SKU_OCCURRENCE", "SKU_QUANTITY", "BOX_OCCURRENCE", "SUPPLY_OCCURRENCE"}


def _seller_id_for_write(current_user: models.User) -> int:
    """Só client mexe. Precisa ter seller_id vinculado."""
    role = current_user.role.value if hasattr(current_user.role, "value") else current_user.role
    if role != "client":
        raise HTTPException(status_code=403, detail="Acesso negado — só o seller gerencia seus insumos")
    if not current_user.seller_id:
        raise HTTPException(status_code=400, detail="Usuário sem seller associado")
    return current_user.seller_id


def _seller_id_for_read(current_user: models.User, seller_id_param: Optional[int]) -> int:
    """client -> o próprio; admin -> exige `?seller_id=` (leitura de suporte)."""
    role = current_user.role.value if hasattr(current_user.role, "value") else current_user.role
    if role == "client":
        if not current_user.seller_id:
            raise HTTPException(status_code=400, detail="Usuário sem seller associado")
        return current_user.seller_id
    if role == "admin":
        if not seller_id_param:
            raise HTTPException(status_code=422, detail="Informe seller_id")
        return seller_id_param
    raise HTTPException(status_code=403, detail="Acesso negado")


def _get_supply(db: Session, seller_id: int, supply_id: int) -> models.ClientSupply:
    supply = (
        db.query(models.ClientSupply)
        .options(
            joinedload(models.ClientSupply.entries),
            joinedload(models.ClientSupply.rules).joinedload(models.ClientSupplyRule.source_supply),
        )
        .filter(models.ClientSupply.id == supply_id, models.ClientSupply.seller_id == seller_id)
        .first()
    )
    if not supply:
        raise HTTPException(status_code=404, detail="Insumo não encontrado")
    return supply


def _supply_name(supply: models.ClientSupply, labels: dict) -> str:
    """Insumo travado de caixa própria é exibido com o apelido da caixa. No banco
    o nome continua sendo a chave ("Própria M")."""
    return labels.get(supply.box_key, supply.name) if supply.locked else supply.name


def _rule_to_out(r: models.ClientSupplyRule, labels: dict) -> dict:
    return {
        "id": r.id,
        "rule_type": r.rule_type.value if hasattr(r.rule_type, "value") else r.rule_type,
        "sku": r.sku,
        "box_key": r.box_key,
        "source_supply_id": r.source_supply_id,
        "source_supply_name": _supply_name(r.source_supply, labels) if r.source_supply else None,
        "box_label": labels.get(r.box_key, r.box_key) if r.box_key else None,
        "quantity": r.quantity,
    }


def _is_disabled_box(supply: models.ClientSupply, conf: list) -> bool:
    return bool(supply.locked and supply.box_key in seller_boxes.disabled_of(conf))


def _to_out(db: Session, supply: models.ClientSupply, de: Optional[date] = None, ate: Optional[date] = None,
            conf: Optional[list] = None) -> dict:
    if conf is None:
        conf = seller_boxes.own_boxes(db, supply.seller_id)
    labels = seller_boxes.labels_of(conf)
    disabled = _is_disabled_box(supply, conf)
    # Caixa própria desligada (14/12/2026): o insumo fica na lista, ZERADO. É só
    # exibição — entradas e consumo continuam no banco e voltam ao religar.
    bal = (dict.fromkeys(("total_entradas", "consumo_estimado", "saldo_estimado",
                          "entradas_periodo", "consumo_periodo"), 0)
           if disabled else supply_calc.compute_balance(db, supply, de, ate))
    return {
        "id": supply.id,
        "seller_id": supply.seller_id,
        "name": _supply_name(supply, labels),
        "count_from_date": supply.count_from_date,
        "locked": supply.locked,
        "box_key": supply.box_key,
        "box_disabled": disabled,
        "entries": [] if disabled else [e for e in supply.entries if e.active],
        "rules": [_rule_to_out(r, labels) for r in supply.rules if r.active],
        **bal,
    }


# ─────────────────────────────────────────────────────────
# LISTAGEM
# ─────────────────────────────────────────────────────────

@router.get("", response_model=list[schemas.ClientSupplyOut])
def list_supplies(
    seller_id: Optional[int] = Query(None),
    de: Optional[date] = Query(None),
    ate: Optional[date] = Query(None),
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_read(current_user, seller_id)

    role = current_user.role.value if hasattr(current_user.role, "value") else current_user.role
    if role == "client":
        # Garante os 4 insumos de caixa própria antes de listar — idempotente.
        supply_calc.ensure_locked_box_supplies(db, sid, today_brasilia())

    supplies = (
        db.query(models.ClientSupply)
        .options(
            joinedload(models.ClientSupply.entries),
            joinedload(models.ClientSupply.rules).joinedload(models.ClientSupplyRule.source_supply),
        )
        .filter(models.ClientSupply.seller_id == sid, models.ClientSupply.active == True)  # noqa: E712
        .order_by(models.ClientSupply.locked.desc(), models.ClientSupply.name.asc())
        .all()
    )
    conf = seller_boxes.own_boxes(db, sid)
    return [_to_out(db, s, de, ate, conf) for s in supplies]


@router.get("/movements", response_model=list[schemas.ClientSupplyMovementOut])
def list_movements(
    seller_id: Optional[int] = Query(None),
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Extrato combinado (entradas + consumo estimado por pedido) — sub-aba Movimentos."""
    sid = _seller_id_for_read(current_user, seller_id)
    return supply_calc.list_movements(db, sid)


# ─────────────────────────────────────────────────────────
# INSUMO
# ─────────────────────────────────────────────────────────

@router.post("", response_model=schemas.ClientSupplyOut, status_code=201)
def create_supply(
    body: schemas.ClientSupplyIn,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    if not body.name.strip():
        raise HTTPException(status_code=422, detail="Nome é obrigatório")
    supply = models.ClientSupply(
        seller_id=sid, name=body.name.strip(), count_from_date=body.count_from_date,
        locked=False, active=True,
    )
    db.add(supply)
    db.commit()
    db.refresh(supply)
    return _to_out(db, supply)


@router.put("/{supply_id}", response_model=schemas.ClientSupplyOut)
def update_supply(
    supply_id: int,
    body: schemas.ClientSupplyIn,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    supply = _get_supply(db, sid, supply_id)
    # A tela devolve o nome que recebeu, que pode ser o apelido da caixa.
    shown = _supply_name(supply, seller_boxes.labels_of(seller_boxes.own_boxes(db, sid)))
    if supply.locked and body.name.strip() not in (supply.name, shown):
        raise HTTPException(status_code=400, detail="Este insumo é travado — o nome não pode ser alterado")
    if not body.name.strip():
        raise HTTPException(status_code=422, detail="Nome é obrigatório")
    if not supply.locked:
        supply.name = body.name.strip()
    supply.count_from_date = body.count_from_date
    db.commit()
    db.refresh(supply)
    return _to_out(db, supply)


@router.delete("/{supply_id}", status_code=204)
def delete_supply(
    supply_id: int,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    supply = _get_supply(db, sid, supply_id)
    if supply.locked:
        raise HTTPException(status_code=400, detail="Este insumo é travado — não pode ser removido")
    supply.active = False
    db.commit()


def _assert_box_enabled(db: Session, supply: models.ClientSupply) -> None:
    """Desligada aparece zerada: lançar nela mudaria um saldo que ninguém vê."""
    if _is_disabled_box(supply, seller_boxes.own_boxes(db, supply.seller_id)):
        raise HTTPException(status_code=400, detail="Esta caixa está desligada. Fale com a Kiwkiw para ligar.")


# ─────────────────────────────────────────────────────────
# ENTRADAS
# ─────────────────────────────────────────────────────────

@router.post("/{supply_id}/entries", response_model=schemas.ClientSupplyOut, status_code=201)
def add_entry(
    supply_id: int,
    body: schemas.ClientSupplyEntryIn,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    supply = _get_supply(db, sid, supply_id)
    _assert_box_enabled(db, supply)
    if body.quantity <= 0:
        raise HTTPException(status_code=422, detail="Quantidade precisa ser maior que zero")
    db.add(models.ClientSupplyEntry(
        supply_id=supply.id, quantity=body.quantity, entry_date=body.entry_date,
        note=body.note.strip(), active=True,
    ))
    db.commit()
    return _to_out(db, _get_supply(db, sid, supply_id))


@router.put("/entries/{entry_id}", response_model=schemas.ClientSupplyOut)
def update_entry(
    entry_id: int,
    body: schemas.ClientSupplyEntryIn,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    entry = (
        db.query(models.ClientSupplyEntry)
        .join(models.ClientSupply, models.ClientSupply.id == models.ClientSupplyEntry.supply_id)
        .filter(models.ClientSupplyEntry.id == entry_id, models.ClientSupply.seller_id == sid)
        .first()
    )
    if not entry:
        raise HTTPException(status_code=404, detail="Entrada não encontrada")
    if body.quantity <= 0:
        raise HTTPException(status_code=422, detail="Quantidade precisa ser maior que zero")
    entry.quantity = body.quantity
    entry.entry_date = body.entry_date
    entry.note = body.note.strip()
    db.commit()
    return _to_out(db, _get_supply(db, sid, entry.supply_id))


@router.delete("/entries/{entry_id}", response_model=schemas.ClientSupplyOut)
def delete_entry(
    entry_id: int,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    entry = (
        db.query(models.ClientSupplyEntry)
        .join(models.ClientSupply, models.ClientSupply.id == models.ClientSupplyEntry.supply_id)
        .filter(models.ClientSupplyEntry.id == entry_id, models.ClientSupply.seller_id == sid)
        .first()
    )
    if not entry:
        raise HTTPException(status_code=404, detail="Entrada não encontrada")
    entry.active = False
    supply_id = entry.supply_id
    db.commit()
    return _to_out(db, _get_supply(db, sid, supply_id))


# ─────────────────────────────────────────────────────────
# BALANÇO (23/09/2026) — ajusta o saldo pro valor físico informado, sem mexer
# nas entradas/consumo já registrados. Lançado como uma entrada especial
# (`is_balance=True`, quantidade pode ser negativa), sempre datada de hoje.
# ─────────────────────────────────────────────────────────

@router.post("/{supply_id}/balance", response_model=schemas.ClientSupplyOut)
def set_balance(
    supply_id: int,
    body: schemas.ClientSupplyBalanceIn,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    supply = _get_supply(db, sid, supply_id)
    _assert_box_enabled(db, supply)
    atual = supply_calc.compute_balance(db, supply)["saldo_estimado"]
    delta = body.new_balance - atual
    if delta == 0:
        return _to_out(db, supply)
    db.add(models.ClientSupplyEntry(
        supply_id=supply.id, quantity=delta, entry_date=today_brasilia(),
        note="", is_balance=True, active=True,
    ))
    db.commit()
    return _to_out(db, _get_supply(db, sid, supply_id))


# ─────────────────────────────────────────────────────────
# REGRAS
# ─────────────────────────────────────────────────────────

def _assert_no_supply_cycle(db: Session, seller_id: int, target_id: int, source_id: int) -> None:
    """
    Impede criar uma regra SUPPLY_OCCURRENCE que feche um ciclo (ex.: A passa
    a depender de B, mas B já depende de A, direta ou indiretamente através de
    outros insumos no meio). Anda pela cadeia de `source_supply_id` a partir
    de `source_id`; se chegar em `target_id`, é ciclo.
    """
    if source_id == target_id:
        raise HTTPException(status_code=400, detail="Um insumo não pode depender de si mesmo")
    seen = {target_id}
    frontier = [source_id]
    rules_by_supply = (
        db.query(models.ClientSupplyRule)
        .join(models.ClientSupply, models.ClientSupply.id == models.ClientSupplyRule.supply_id)
        .filter(
            models.ClientSupply.seller_id == seller_id,
            models.ClientSupplyRule.rule_type == models.SupplyRuleType.SUPPLY_OCCURRENCE,
            models.ClientSupplyRule.active == True,  # noqa: E712
        )
        .all()
    )
    while frontier:
        current = frontier.pop()
        if current in seen:
            raise HTTPException(
                status_code=400,
                detail="Essa regra fecharia um ciclo entre insumos (um dependeria do outro em círculo)",
            )
        seen.add(current)
        for r in rules_by_supply:
            if r.supply_id == current and r.source_supply_id:
                frontier.append(r.source_supply_id)


@router.post("/{supply_id}/rules", response_model=schemas.ClientSupplyOut, status_code=201)
def add_rule(
    supply_id: int,
    body: schemas.ClientSupplyRuleIn,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    supply = _get_supply(db, sid, supply_id)
    if supply.locked:
        raise HTTPException(status_code=400, detail="Este insumo é travado — a regra não pode ser alterada")
    if body.rule_type not in _RULE_TYPES_SELLER:
        raise HTTPException(status_code=422, detail=f"Tipo de regra inválido: {body.rule_type}")
    if body.quantity <= 0:
        raise HTTPException(status_code=422, detail="Quantidade precisa ser maior que zero")

    box_key = None
    source_supply_id = None
    sku = None

    if body.rule_type == "BOX_OCCURRENCE":
        box_key = (body.box_key or "").strip()
        if box_key not in CANONICAL_BOXES:
            raise HTTPException(status_code=422, detail="Escolha uma caixa válida")
    elif body.rule_type == "SUPPLY_OCCURRENCE":
        if not body.source_supply_id:
            raise HTTPException(status_code=422, detail="Escolha o insumo de origem")
        source = _get_supply(db, sid, body.source_supply_id)  # 404 se não existir/for de outro seller
        _assert_no_supply_cycle(db, sid, supply.id, source.id)
        source_supply_id = source.id
    elif body.rule_type != "PER_ORDER":
        sku = (body.sku or "").strip()
        if not sku:
            raise HTTPException(status_code=422, detail="Informe o SKU para esta regra")

    db.add(models.ClientSupplyRule(
        supply_id=supply.id,
        rule_type=models.SupplyRuleType(body.rule_type),
        sku=sku,
        box_key=box_key,
        source_supply_id=source_supply_id,
        quantity=body.quantity,
        active=True,
    ))
    db.commit()
    return _to_out(db, _get_supply(db, sid, supply_id))


@router.delete("/rules/{rule_id}", response_model=schemas.ClientSupplyOut)
def delete_rule(
    rule_id: int,
    current_user: models.User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    sid = _seller_id_for_write(current_user)
    rule = (
        db.query(models.ClientSupplyRule)
        .join(models.ClientSupply, models.ClientSupply.id == models.ClientSupplyRule.supply_id)
        .filter(models.ClientSupplyRule.id == rule_id, models.ClientSupply.seller_id == sid)
        .first()
    )
    if not rule:
        raise HTTPException(status_code=404, detail="Regra não encontrada")
    if rule.supply.locked:
        raise HTTPException(status_code=400, detail="Este insumo é travado — a regra não pode ser removida")
    rule.active = False
    supply_id = rule.supply_id
    db.commit()
    return _to_out(db, _get_supply(db, sid, supply_id))
