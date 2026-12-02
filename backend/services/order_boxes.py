"""
Várias caixas por NF (02/12/2026).

Regra única, usada por scanning, faturamento e insumos:
  - tabela `order_boxes` vazia  -> vale só `Order.box_used` (NF antiga ou com 1 caixa)
  - tabela com linhas           -> essas linhas, em ordem; `Order.box_used` = 1ª caixa

`box_used` NUNCA deixa de refletir a 1ª caixa: é o que mantém tudo que já lia
esse campo (travas de concluir/interromper, Faturamento antigo) funcionando.
Nada aqui faz commit — quem chama decide.
"""
from typing import List

from .. import models
from ..timezone_utils import now_brasilia


def box_keys(order) -> List[str]:
    """Caixas da NF, em ordem. Repetição é válida (2× caixa 3)."""
    rows = list(order.boxes or [])
    if rows:
        return [b.box_key for b in rows]
    return [order.box_used] if order.box_used else []


def _sync_first(order) -> None:
    order.box_used = order.boxes[0].box_key if order.boxes else None


def _materialize_legacy(order, user_id) -> None:
    """NF com `box_used` e sem linhas: vira a linha 0 antes de acrescentar outra."""
    if not order.boxes and order.box_used:
        order.boxes.append(models.OrderBox(
            box_key=order.box_used, position=0, added_by_id=user_id, added_at=now_brasilia()))


def add_box(order, key: str, user_id) -> None:
    _materialize_legacy(order, user_id)
    order.boxes.append(models.OrderBox(
        box_key=key, position=len(order.boxes), added_by_id=user_id, added_at=now_brasilia()))
    _sync_first(order)


def remove_box_at(order, index: int, user_id) -> str:
    """Remove a caixa na posição `index` (0-based) e devolve a chave removida."""
    _materialize_legacy(order, user_id)
    removed = order.boxes.pop(index)
    for i, b in enumerate(order.boxes):
        b.position = i
    _sync_first(order)
    return removed.box_key


def clear_boxes(order) -> None:
    order.boxes[:] = []
    order.box_used = None


def replace_with_single(order, key, user_id) -> None:
    """Caminho do endpoint antigo (PATCH /box): troca tudo por uma única caixa."""
    order.boxes[:] = []
    order.box_used = key or None
    # Sem linha: a tabela vazia + box_used já representa "uma caixa".
