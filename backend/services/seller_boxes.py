"""
Caixas PRÓPRIAS por seller (14/12/2026): ligar/desligar e renomear.

Só as de `PROPRIO_BOXES`. As caixas da Kiwkiw (1 a 11 e Saco de Embarque)
aparecem sempre, para todos, com o nome de sempre.

  - sem linha na tabela -> ligada e com o nome padrão (como sempre foi)
  - `enabled=False`     -> some dos botões da bipagem; NF antiga, cobrança e
                           correção pelo Faturamento continuam iguais
  - `label`             -> SÓ exibição. O que se grava em `box_used`,
                           `order_boxes`, preço, grupo A e insumo é sempre a
                           chave canônica ("Própria M"); nunca gravar o apelido.
"""
from typing import Dict, List, Optional

from sqlalchemy.orm import Session

from .. import models
from .billing_calc import PROPRIO_BOXES

MAX_LABEL = 40


def own_boxes(db: Session, seller_id: Optional[int]) -> List[dict]:
    """As caixas próprias do seller, na ordem canônica: {box_key, enabled, label}."""
    rows = {
        r.box_key: r
        for r in db.query(models.SellerOwnBox)
        .filter(models.SellerOwnBox.seller_id == seller_id).all()
    } if seller_id else {}
    return [{
        "box_key": k,
        "enabled": rows[k].enabled if k in rows else True,
        "label": (rows[k].label or None) if k in rows else None,
    } for k in PROPRIO_BOXES]


def labels_of(conf: List[dict]) -> Dict[str, str]:
    """{chave: apelido}, só das renomeadas."""
    return {c["box_key"]: c["label"] for c in conf if c["label"]}


def disabled_of(conf: List[dict]) -> set:
    return {c["box_key"] for c in conf if not c["enabled"]}


def save_own_boxes(db: Session, seller_id: int, items: List[dict]) -> List[str]:
    """Grava as caixas recebidas (as ausentes ficam como estão) e devolve o que
    mudou, em texto, para a auditoria. Não faz commit."""
    before = {c["box_key"]: c for c in own_boxes(db, seller_id)}
    rows = {
        r.box_key: r
        for r in db.query(models.SellerOwnBox)
        .filter(models.SellerOwnBox.seller_id == seller_id).all()
    }
    changes = []
    for it in items:
        key, enabled, label = it["box_key"], bool(it["enabled"]), it["label"] or None
        old = before[key]
        if old["enabled"] == enabled and old["label"] == label:
            continue
        row = rows.get(key)
        if row is None:
            row = models.SellerOwnBox(seller_id=seller_id, box_key=key)
            db.add(row)
        row.enabled, row.label = enabled, label
        if old["enabled"] != enabled:
            changes.append(f"{key}: {'ligada' if enabled else 'desligada'}")
        if old["label"] != label:
            changes.append(f"{key}: nome {old['label'] or 'padrão'} -> {label or 'padrão'}")
    return changes


def rename_payload(payload: dict, labels: Dict[str, str], both: bool) -> None:
    """Troca a chave pelo nome nas linhas e nos parâmetros da fatura, só para
    EXIBIR. `both=True` (documentos internos): "Própria M (Apelido)"."""
    if not labels:
        return

    def name(key: str) -> str:
        lb = labels.get(key)
        if not lb:
            return key
        return f"{key} ({lb})" if both else lb

    def names(txt):
        # As chaves canônicas não têm vírgula: dá para separar sem ambiguidade.
        return ", ".join(name(p.strip()) for p in txt.split(",")) if txt else txt

    for ln in (payload.get("b2c_lines") or []) + (payload.get("b2b_lines") or []):
        ln["box"] = names(ln.get("box"))
        if ln.get("boxes"):
            ln["boxes"] = [name(k) for k in ln["boxes"]]
        if ln.get("box_norm"):
            ln["box_norm"] = name(ln["box_norm"])
    params = payload.get("params")
    if params and any(k in labels for k in
                      (p.strip() for p in (params.get("tipos_caixa_inclusos") or "").split(","))):
        payload["params"] = {**params, "tipos_caixa_inclusos": names(params["tipos_caixa_inclusos"])}
