"""
WMS Kiwkiw - Serviço de Gestão de Estoque
Atualiza posições de estoque a partir das movimentações.
Reproduz a lógica da macro 'atualizar_estoque()'.
"""

import csv
import os
from datetime import date, datetime, timedelta
from typing import List, Optional, Dict, Set, Tuple
from collections import defaultdict

from sqlalchemy.orm import Session, joinedload
from sqlalchemy.orm.attributes import set_committed_value
from sqlalchemy import func, text, bindparam, case, select

from .. import models
from ..timezone_utils import now_brasilia, today_brasilia

# Mapa de normalização para valores legados ('IN'/'OUT') no campo movement_type
_MT_NORM = {
    "IN":     models.MovementType.IN,
    "OUT":    models.MovementType.OUT,
    "E":      models.MovementType.IN,
    "S":      models.MovementType.OUT,
    "ENTRADA":models.MovementType.IN,
    "SAÍDA":  models.MovementType.OUT,
    "SAIDA":  models.MovementType.OUT,
}


def _normalize_movement_type(raw) -> models.MovementType:
    """Converte valor de movement_type (incluindo legados 'IN'/'OUT') para enum."""
    if isinstance(raw, models.MovementType):
        return raw
    s = str(raw or "").strip().upper()
    return _MT_NORM.get(s, models.MovementType.OUT)


def calculate_stock_level(current_stock: int) -> str:
    """
    Classifica o nível de estoque.
    Baseado na lógica da planilha ESTOQUE (coluna Nível).
    """
    if current_stock > 600:
        return "ALTO"
    elif current_stock > 300:
        return "MÉDIO"
    else:
        return "BAIXO"


def compute_forecast_status(current_stock: int, avg_daily_sales_60d: float) -> Tuple[str, Optional[int]]:
    """
    Classifica o SKU por giro (dias de cobertura), não por quantidade absoluta.
    Fonte única — usada pela tela de Estoque, pelo Portal e pelo Dashboard do
    seller, pra "Alto"/"Médio"/"Baixo" sempre significar a mesma coisa em
    qualquer tela: quantos dias esse saldo dura no ritmo de venda dos últimos
    60 dias.
    """
    current_stock = current_stock or 0
    if current_stock <= 0:
        return "Sem Produto", 0
    if not avg_daily_sales_60d:
        return "Sem Saídas 60d", None

    days_remaining = round(current_stock / avg_daily_sales_60d)
    if days_remaining < 30:
        return "Baixo", days_remaining
    elif days_remaining <= 60:
        return "Médio", days_remaining
    else:
        return "Alto", days_remaining


# ==================================================================
# BAIXA DE ESTOQUE NA IMPORTAÇÃO (06/08/2026)
# ==================================================================
# Até 06/08/2026 o estoque era sensibilizado quando o pedido era CONCLUÍDO na
# bipagem. Isso deixava o estoque do seller defasado por até ~24h (vendeu
# segunda 20h, manuseio na terça 17h) — inviável para o seller acompanhar.
#
# Agora a baixa acontece no fim da IMPORTAÇÃO, NF a NF. A bipagem NÃO mexe mais
# em estoque: virou conferência e auditoria.
#
# Uma NF só baixa se estiver liberada:
#   - transportadora preenchida
#   - todos os SKUs dela com produto ATIVO cadastrado no seller
# Sem isso ela fica pendente (stock_applied_at vazio) e baixa SOZINHA quando a
# pendência for resolvida — ver apply_stock_for_order() chamado no
# PATCH /orders/{id}/carrier e no cadastro/reativação de produto.
#
# ⚠️ O SINAL vem do file_type do pedido (configuração de NÍVEL DE ARQUIVO), e
# NÃO da natureza da NF: arquivo "Entrada" soma tudo, qualquer outro subtrai
# tudo. O NATURE_TYPE_MAP deixou de decidir sinal de movimento.
#
# ── ÚNICA EXCEÇÃO: EXCEDENTE DE CONFERÊNCIA NA ENTRADA (17/08/2026) ─────────
# A frase "a bipagem NÃO mexe mais em estoque" tem exatamente uma exceção, e ela
# é estreita de propósito:
#
#   - só em NF de ENTRADA;
#   - só o EXCEDENTE, isto é, o que foi bipado ALÉM do que a NF previa;
#   - NUNCA a quantidade da NF, que continua baixando exclusivamente no import.
#
# Motivo: na entrada acontece de o seller mandar mais do que a NF diz, e o que
# vale para o estoque é o que chegou fisicamente. O operador registra o que
# contou; a diferença vira um movimento próprio via apply_scan_overage().
#
# ⚠️ NÃO reintroduzir baixa de estoque em process_scan além disso — nem para a
# quantidade da NF, nem em interrupt/force-complete. Ver routers/scanning.py.
#
# ══════════════════════════════════════════════════════════════════════════
# ⚠️ REVOGADO PARA A ENTRADA EM 24/08/2026 — LEIA ANTES DE MEXER
# ══════════════════════════════════════════════════════════════════════════
# Tudo acima continua valendo para a SAÍDA. A ENTRADA passou a funcionar ao
# contrário: o estoque NÃO entra mais na importação, e sim quando o operador
# aperta FINALIZAR no Scanner, pela quantidade que ele CONTOU FISICAMENTE.
#
# Motivo: vinha quantidade a menos de um SKU e, como o estoque já tinha entrado
# pela quantidade da NF, alguém precisava chamar o gerente para acertar na mão
# na tela de Estoque. Agora o que entra é o que chegou, sem etapa manual.
#
# Consequências que NÃO são acidentais:
#   - o EXCEDENTE em tempo real (apply_scan_overage, 17/08/2026) deixou de ser
#     chamado: a sobra agora entra junto do resto, na finalização. As funções
#     continuam aqui porque os movimentos já gravados precisam ser reconhecidos
#     (bloqueio de troca de file_type) — ver apply_scan_overage abaixo;
#   - NF de entrada NÃO auto-conclui na última bipagem: só o botão Finalizar
#     conclui, senão ela fecharia antes de o operador achar a sobra;
#   - apply_stock_for_orders() PULA entrada — no import e nos destravamentos.
#
# Como a virada é decidida (não há corte por data, de propósito):
#   stock_applied_at vazio  -> nunca entrou -> Finalizar lança pela contagem
#   stock_applied_at cheio  -> já entrou no import (antes de 24/08) -> Finalizar
#                              só conclui a NF, sem tocar em estoque
# Um corte por data dependeria do horário exato do deploy: errar para trás faria
# a NF importada na manhã do deploy entrar DUAS vezes. Ver apply_stock_for_entry.

# Status em que a NF não deve baixar estoque de jeito nenhum.
STOCK_BLOCKED_STATUSES = (
    models.OrderStatus.CANCELLED,
    models.OrderStatus.INACTIVE,
)


# ── CORTE DE ERA (10/08/2026) ──────────────────────────────────────────────
# `stock_applied_at` nasceu em 06/08/2026 e NÃO houve backfill. Toda NF anterior
# a isso tem a coluna vazia, inclusive as que já baixaram estoque pela regra
# antiga (na conclusão da bipagem). Sem este corte:
#
#   1. o aviso do Dashboard contava o histórico inteiro (6.703 NFs em 10/08,
#      quase todas já corretas);
#   2. pior — "resolver" uma delas (preencher transportadora, cadastrar
#      produto) chamava a baixa DE NOVO e o estoque saía duas vezes. Reproduzido
#      em teste: 90 -> 80, dois movimentos para a mesma NF.
#
# O corte é 07/08 e não 06/08 de propósito: a feature subiu em algum momento do
# dia 06 e uma NF importada antes do deploy naquele mesmo dia também é da era
# antiga. Esconder uma NF a mais só deixa de mexer no estoque; deixar uma a
# menos de fora corrompe o estoque em silêncio.
#
# ⚠️ Consequência aceita pelo dono do sistema em 10/08/2026: NF anterior ao
# corte que ficou PENDENTE de verdade (nunca bipada, nunca baixou) fica
# invisível no aviso para sempre. Foi a opção escolhida sabendo disso.
STOCK_ERA_CUTOFF = datetime(2026, 8, 7, 0, 0, 0)


def is_pre_stock_era(order) -> bool:
    """
    Esta NF é anterior à baixa-na-importação? Se for, o estoque dela já foi
    tratado pela regra antiga e ninguém deve mexer.

    ⚠️ `imported_at` ausente conta como NÃO sendo da era antiga (ou seja,
    baixa normalmente). É o caso do próprio import, onde o objeto pode ainda
    não ter o default preenchido — tratar como era antiga ali faria a
    importação parar de baixar estoque em silêncio, que é justamente o
    desastre oposto.
    """
    imported = getattr(order, "imported_at", None)
    return imported is not None and imported < STOCK_ERA_CUTOFF


def is_entrada_order(order) -> bool:
    """
    Esta NF é de ENTRADA? Fonte de verdade única desse teste.

    Decide pelo file_type do PEDIDO (não o da sessão): os dois normalmente andam
    juntos, mas divergem na NF órfã que o PATCH /sessions/{id}/config deixa de
    fora da troca de tipo. Tolerante a valor legado gravado como texto.

    A entrada tem regra de estoque própria desde 24/08/2026 (entra na
    finalização da bipagem, não no import) — ver o cabeçalho deste arquivo.
    """
    raw = getattr(order, "file_type", None)
    raw = raw.value if hasattr(raw, "value") else raw
    return str(raw or "").strip().lower() in ("entrada", "import", "in")


def order_stock_sign(order) -> models.MovementType:
    """
    Sinal do movimento a partir do file_type do pedido.
    Tolerante a valor legado gravado como texto ('entrada'/'Entrada').
    """
    return models.MovementType.IN if is_entrada_order(order) else models.MovementType.OUT


def order_has_stock_applied(order, db: Session) -> bool:
    """
    Esta NF está com estoque baixado neste momento?

    Cobre as duas eras sem precisar de backfill em produção:
      - a partir de 06/08/2026: a coluna stock_applied_at responde direto;
      - antes disso: não existia a coluna, a baixa acontecia na conclusão da
        bipagem — então pedido COMPLETED/INTERRUPTED daquela época está
        baixado. Confirmamos pelo movimento real (consulta indexada por
        order_id, e só no caminho de estorno — nunca em tela de lista).
    """
    if getattr(order, "stock_applied_at", None):
        return True
    if order.status not in (models.OrderStatus.COMPLETED, models.OrderStatus.INTERRUPTED):
        return False
    return db.execute(
        text("SELECT 1 FROM stock_movements WHERE order_id = :oid LIMIT 1"),
        {"oid": order.id},
    ).first() is not None


def _registered_sku_pairs(db: Session, pairs: set) -> set:
    """
    Dado um conjunto de (seller_id, sku), devolve os que TÊM produto ativo.
    Uma consulta só, com dois IN — usa o índice uq_seller_sku (mesmo padrão
    da correção do master_dashboard). Não fazer isso item a item dentro de
    laço: é o N+1 que já derrubou esta base 3 vezes.
    """
    if not pairs:
        return set()
    seller_ids = {p[0] for p in pairs}
    skus = {p[1] for p in pairs}
    rows = db.query(models.Product.seller_id, models.Product.sku).filter(
        models.Product.seller_id.in_(seller_ids),
        models.Product.sku.in_(skus),
        models.Product.active == True,  # noqa: E712
    ).all()
    return {(r[0], r[1]) for r in rows}


def _discontinued_pairs(db: Session, pairs: set) -> set:
    """
    Dado um conjunto de (seller_id, sku), devolve os que estão DESCONTINUADOS
    (tabela `discontinued_skus`, 13/09/2026). Mesmo padrão de
    `_registered_sku_pairs`: uma consulta só, com dois IN.
    """
    if not pairs:
        return set()
    seller_ids = {p[0] for p in pairs}
    skus = {p[1] for p in pairs}
    rows = db.query(models.DiscontinuedSku.seller_id, models.DiscontinuedSku.sku).filter(
        models.DiscontinuedSku.seller_id.in_(seller_ids),
        models.DiscontinuedSku.sku.in_(skus),
    ).all()
    return {(r[0], r[1]) for r in rows}


def evaluate_orders_for_stock(orders: List, db: Session) -> Dict[int, Dict]:
    """
    Para cada pedido, diz se ele pode baixar estoque e o que está faltando.
    Devolve {order_id: {"missing_carrier", "missing_skus", "discontinued_skus",
    "can_apply"}}.

    ⚠️ `discontinued_skus` NÃO entra em `missing_skus`: são coisas diferentes.
    `missing_skus` alimenta o modal de "cadastrar produto faltante" — cadastrar
    de novo um SKU descontinuado não faz sentido, ele já tem produto, só está
    bloqueado de propósito. Quem consome os dois campos precisa tratá-los
    separado.
    """
    pairs = set()
    for o in orders:
        for it in o.items:
            pairs.add((o.seller_id, it.sku))
    registered = _registered_sku_pairs(db, pairs)
    discontinued = _discontinued_pairs(db, pairs)

    result = {}
    for o in orders:
        missing_carrier = not (o.carrier or "").strip()
        missing_skus = sorted({
            it.sku for it in o.items
            if (o.seller_id, it.sku) not in registered
        })
        discontinued_skus = sorted({
            it.sku for it in o.items
            if (o.seller_id, it.sku) in discontinued
        })
        result[o.id] = {
            "missing_carrier": missing_carrier,
            "missing_skus": missing_skus,
            "discontinued_skus": discontinued_skus,
            "can_apply": (not missing_carrier) and (not missing_skus) and (not discontinued_skus),
        }
    return result


def _write_stock_for_order(order, db: Session, operator_id: Optional[int] = None) -> Dict:
    """
    Grava os movimentos de UMA NF e carimba stock_applied_at.
    Não valida nada — quem chama já decidiu que pode. Devolve as posições
    tocadas: {(seller_id, sku): (position, delta_assinado)}.
    """
    movement_type = order_stock_sign(order)
    signal = 1 if movement_type == models.MovementType.IN else -1
    touched = {}

    for item in order.items:
        db.add(models.StockMovement(
            seller_id=order.seller_id,
            sku=item.sku,
            product_name=item.product_name,
            # Data em que a Kiwkiw importou o arquivo — não a data da NF.
            movement_date=today_brasilia(),
            movement_type=movement_type,
            quantity=item.quantity,
            adjusted_quantity=item.quantity,
            nf_number=order.nf_number,
            nature=order.nature,
            order_id=order.id,
            session_id=order.session_id,
            operator_id=operator_id,
        ))
        position = update_stock_position(
            seller_id=order.seller_id,
            sku=item.sku,
            product_name=item.product_name or item.sku,
            movement_type=movement_type,
            quantity=item.quantity,
            db=db,
        )
        key = (order.seller_id, item.sku)
        prev_pos, prev_delta = touched.get(key, (position, 0))
        touched[key] = (position, prev_delta + signal * item.quantity)

    order.stock_applied_at = now_brasilia()
    return touched


def apply_stock_for_orders(
    orders: List,
    db: Session,
    operator_id: Optional[int] = None,
) -> Dict:
    """
    Baixa o estoque de um LOTE de NFs (usado na importação).

    Idempotente: pula quem já baixou e quem está cancelado/inativo.
    Não commita — quem chama decide. Se qualquer coisa estourar aqui, a
    exceção sobe: o import inteiro deve ser desfeito (regra do usuário).

    Devolve:
      applied       -> [order_id, ...] que baixaram agora
      pending       -> [{order_id, nf_number, seller_id, seller_name,
                         customer_name, missing_carrier, missing_skus}]
      negatives     -> [{seller_id, seller_name, sku, product_name,
                         current_stock, applied_qty, was_negative_before}]
      missing_skus  -> {(seller_id, sku)} agregado, para o modal de cadastro
    """
    # ⚠️ `is_pre_stock_era` é a trava que impede a BAIXA DUPLA de NF antiga —
    # não é cosmética. A coluna sozinha não basta: NF anterior a 06/08/2026 tem
    # a coluna vazia e o estoque já baixado. Sem isso, preencher a transportadora
    # de uma nota velha subtraía o mesmo item de novo.
    # ⚠️ ENTRADA NÃO BAIXA AQUI desde 24/08/2026 — o estoque dela entra na
    # finalização da bipagem, pela quantidade contada (apply_stock_for_entry).
    # O filtro vale para o import E para os destravamentos que chamam esta
    # função (PATCH /orders/{id}/carrier, cadastro de produto): sem ele, um
    # destravamento faria a entrada baixar pela quantidade da NF pelas costas
    # do operador, que é exatamente o que a mudança removeu.
    candidates = [
        o for o in orders
        if o.status not in STOCK_BLOCKED_STATUSES
        and not getattr(o, "stock_applied_at", None)
        and not is_pre_stock_era(o)
        and not is_entrada_order(o)
    ]

    applied: List[int] = []
    pending: List[Dict] = []
    negatives: List[Dict] = []
    missing_pairs: Dict = {}

    if not candidates:
        return {"applied": applied, "pending": pending,
                "negatives": negatives, "missing_skus": missing_pairs}

    evaluation = evaluate_orders_for_stock(candidates, db)

    # Foto do estoque ANTES de aplicar, para saber quem já estava negativo.
    pairs = {
        (o.seller_id, it.sku)
        for o in candidates
        if evaluation[o.id]["can_apply"]
        for it in o.items
    }
    before = {}
    if pairs:
        seller_ids = {p[0] for p in pairs}
        skus = {p[1] for p in pairs}
        for row in db.query(
            models.StockPosition.seller_id,
            models.StockPosition.sku,
            models.StockPosition.current_stock,
        ).filter(
            models.StockPosition.seller_id.in_(seller_ids),
            models.StockPosition.sku.in_(skus),
        # Trava as posições do lote SEMPRE na mesma ordem antes de somar
        # (16/09/2026). A soma em update_stock_position já trava linha a linha;
        # sem ordem fixa, dois lotes com os mesmos SKUs em ordens diferentes
        # podiam travar um esperando o outro (deadlock). No SQLite é ignorado.
        ).order_by(
            models.StockPosition.seller_id, models.StockPosition.sku,
        ).with_for_update().all():
            before[(row[0], row[1])] = row[2] or 0

    touched_all: Dict = {}
    for order in candidates:
        ev = evaluation[order.id]
        if not ev["can_apply"]:
            seller = getattr(order, "seller", None)
            pending.append({
                "order_id": order.id,
                "nf_number": order.nf_number,
                "seller_id": order.seller_id,
                "seller_name": seller.trade_name if seller else None,
                "customer_name": order.customer_name,
                "missing_carrier": ev["missing_carrier"],
                "missing_skus": ev["missing_skus"],
                "discontinued_skus": ev["discontinued_skus"],
            })
            for sku in ev["missing_skus"]:
                key = (order.seller_id, sku)
                if key not in missing_pairs:
                    name = next(
                        (it.product_name for it in order.items if it.sku == sku),
                        sku,
                    )
                    missing_pairs[key] = {
                        "seller_id": order.seller_id,
                        "seller_name": seller.trade_name if seller else None,
                        "sku": sku,
                        "product_name": name,
                        "nf_numbers": [],
                    }
                if order.nf_number not in missing_pairs[key]["nf_numbers"]:
                    missing_pairs[key]["nf_numbers"].append(order.nf_number)
            continue

        touched = _write_stock_for_order(order, db, operator_id=operator_id)
        applied.append(order.id)
        for key, (position, delta) in touched.items():
            prev_pos, prev_delta = touched_all.get(key, (position, 0))
            touched_all[key] = (position, prev_delta + delta)

    # Relatório de negativos — feito DEPOIS da baixa, sobre a posição final.
    seller_names = {
        o.seller_id: (o.seller.trade_name if getattr(o, "seller", None) else None)
        for o in candidates
    }
    for (seller_id, sku), (position, delta) in touched_all.items():
        if (position.current_stock or 0) < 0:
            negatives.append({
                "seller_id": seller_id,
                "seller_name": seller_names.get(seller_id),
                "sku": sku,
                "product_name": position.product_name or sku,
                "current_stock": position.current_stock or 0,
                "applied_qty": delta,
                "was_negative_before": before.get((seller_id, sku), 0) < 0,
            })
    negatives.sort(key=lambda n: ((n["seller_name"] or ""), n["sku"]))

    # Controle de Vencimentos — Fase 3 (03/11/2026). FEFO roda DEPOIS da baixa,
    # em savepoint próprio por order. Falha aqui NUNCA desfaz a baixa (ver
    # cabeçalho de services/expiry_hooks.py).
    try:
        from . import expiry_hooks
        applied_orders = [o for o in candidates if o.id in applied]
        if applied_orders:
            expiry_hooks.allocate_fefo_for_orders(
                db, orders=applied_orders, operator_id=operator_id,
            )
    except Exception:
        # Nunca propaga: a camada de vencimentos é informativa.
        pass

    return {
        "applied": applied,
        "pending": pending,
        "negatives": negatives,
        "missing_skus": missing_pairs,
    }


def apply_stock_for_order(order, db: Session, operator_id: Optional[int] = None) -> Dict:
    """
    Versão de UMA NF — usada quando a pendência é resolvida (transportadora
    preenchida, produto cadastrado). Mesmo relatório do lote.
    """
    return apply_stock_for_orders([order], db, operator_id=operator_id)


# ══════════════════════════════════════════════════════════════════════════
# ENTRADA — ESTOQUE ENTRA NA FINALIZAÇÃO DA BIPAGEM (24/08/2026)
# ══════════════════════════════════════════════════════════════════════════

def entry_divergence_note(
    sku: str,
    counted: int,
    expected: int,
    nf_number: Optional[str],
    operator_name: Optional[str] = None,
) -> str:
    """
    Texto gravado em StockMovement.observation quando o contado difere da NF.

    Serve tanto para sobra quanto para falta — é o mesmo formato, aprovado pelo
    dono do sistema em 24/08/2026, e é o que aparece no relatório de Estoque.
    """
    quem = f" Conferido por {operator_name}" if operator_name else " Conferido"
    return (
        f"SKU {sku} — recebemos {counted} unidades e não {expected} "
        f"conforme NF {nf_number or '(sem número)'}."
        f"{quem} em {today_brasilia().strftime('%d/%m/%Y')}."
    )


def apply_stock_for_entry(
    order,
    db: Session,
    counted: Dict[str, int],
    expected: Dict[str, int],
    operator_id: Optional[int] = None,
    operator_name: Optional[str] = None,
    adjusted: Optional[Dict[str, Dict]] = None,
    manual_reason: Optional[str] = None,
) -> Dict:
    """
    Lança no estoque o que foi CONTADO numa NF de entrada, na finalização.

    `manual_reason` (admin, 09/11/2026): lançamento pela quantidade da NF SEM
    bipagem; cada movimento ganha essa observação. Vazio = comportamento normal.

    `adjusted` ({sku: {"original": int, "reason": str}}) marca os SKUs cuja
    contagem foi corrigida na tela de conferência (Finalizar). `counted` já vem
    com o valor corrigido; aqui só entra o registro na observação do movimento.

    `counted` e `expected` vêm por SKU já consolidados (o mesmo SKU pode estar
    em dois OrderItem — componente de kit + linha avulsa). Quem monta é
    routers/scanning.py, que é dono das contagens de bipagem.

    Diferente de _write_stock_for_order(), que usa item.quantity: aqui a
    quantidade é a CONTAGEM FÍSICA do operador. É essa a mudança de 24/08/2026.

    ⚠️ NÃO baixa se a NF já tem stock_applied_at — é assim (e não por corte de
    data) que a NF importada ANTES da mudança, que já entrou pela quantidade da
    NF, não entra uma segunda vez. Ver o cabeçalho deste arquivo.

    Não commita — quem chama decide.

    Devolve:
      applied      -> True se gravou movimentos agora
      skipped      -> motivo, quando applied=False
      divergences  -> [{sku, product_name, counted, expected, diff, note}]
      movements    -> quantos movimentos foram gravados
    """
    divergences: List[Dict] = []

    if order.status in STOCK_BLOCKED_STATUSES:
        return {"applied": False, "skipped": "order_blocked",
                "divergences": divergences, "movements": 0}

    # Já entrou (import da era anterior a 24/08/2026, ou finalização repetida).
    if getattr(order, "stock_applied_at", None):
        return {"applied": False, "skipped": "already_applied",
                "divergences": divergences, "movements": 0}

    # Era anterior a 06/08/2026: estoque tratado pela regra antiga, ninguém mexe.
    if is_pre_stock_era(order):
        return {"applied": False, "skipped": "pre_stock_era",
                "divergences": divergences, "movements": 0}

    movement_type = order_stock_sign(order)
    names = {it.sku: it.product_name for it in order.items}

    # Todo SKU da NF entra na conta, mesmo o que não foi bipado: ele é uma
    # divergência de 100% e precisa ficar registrada no relatório de Estoque.
    skus = sorted(set(expected) | {s for s, q in counted.items() if q})
    movements = 0

    for sku in skus:
        qty = int(counted.get(sku, 0) or 0)
        exp = int(expected.get(sku, 0) or 0)
        product_name = names.get(sku) or sku

        note = None
        if qty != exp:
            note = entry_divergence_note(
                sku=sku, counted=qty, expected=exp,
                nf_number=order.nf_number, operator_name=operator_name,
            )
            divergences.append({
                "sku": sku,
                "product_name": product_name,
                "counted": qty,
                "expected": exp,
                "diff": qty - exp,
                "note": note,
            })

        adj = (adjusted or {}).get(sku)
        if adj:
            nota_adj = (
                f"Contagem corrigida na conferência de {adj['original']} para {qty} "
                f"unidades. Motivo: {adj['reason']}."
            )
            note = f"{note} {nota_adj}" if note else f"SKU {sku} — {nota_adj}"

        if manual_reason:
            nota_manual = (
                f"Lançado pela NF sem bipagem por {operator_name or 'admin'} em "
                f"{today_brasilia().strftime('%d/%m/%Y')}. Motivo: {manual_reason}."
            )
            note = f"{note} {nota_manual}" if note else f"SKU {sku} — {nota_manual}"

        # SKU que não chegou (qty=0) grava um movimento de quantidade ZERO só
        # para carregar a observação: numericamente é inócuo (não mexe na
        # posição) e é o que faz a falta aparecer no relatório de Estoque, que
        # é onde o time procura. Sem isso, "não veio nada deste SKU" sumiria.
        if qty == 0 and exp == 0:
            continue

        # ORM e não SQL puro: o SQLAlchemy grava o NOME do enum ('IN'), único
        # rótulo válido no Postgres de produção. Ver CLAUDE.md.
        db.add(models.StockMovement(
            seller_id=order.seller_id,
            sku=sku,
            product_name=product_name,
            movement_date=today_brasilia(),
            movement_type=movement_type,
            quantity=qty,
            adjusted_quantity=qty,
            nf_number=order.nf_number,
            nature=order.nature,
            order_id=order.id,
            session_id=order.session_id,
            operator_id=operator_id,
            observation=note,
        ))
        movements += 1

        if qty > 0:
            update_stock_position(
                seller_id=order.seller_id,
                sku=sku,
                product_name=product_name,
                movement_type=movement_type,
                quantity=qty,
                db=db,
            )

    order.stock_applied_at = now_brasilia()

    return {
        "applied": True,
        "skipped": None,
        "divergences": divergences,
        "movements": movements,
    }


# Marca gravada em StockMovement.observation para todo excedente de conferência.
# É por ela que order_has_scan_overage() reconhece o movimento depois — então o
# prefixo NÃO pode mudar sem migrar os registros existentes.
OVERAGE_TAG = "EXCEDENTE DE CONFERENCIA"


def apply_scan_overage(
    order,
    sku: str,
    product_name: Optional[str],
    quantity: int,
    db: Session,
    operator_id: Optional[int] = None,
    expected_qty: Optional[int] = None,
    operator_name: Optional[str] = None,
) -> models.StockPosition:
    """
    Lança no estoque o que foi bipado ALÉM do que a NF previa (só ENTRADA).

    É a única exceção à regra de que a bipagem não mexe em estoque — ver o
    cabeçalho deste arquivo antes de mexer aqui.

    `quantity` é só a DIFERENÇA deste bipe, já calculada por quem chama
    (process_scan), nunca o total bipado: chamar duas vezes com o total dobraria
    o estoque.

    O movimento nasce com o `order_id` da NF de propósito — é isso que faz o
    estorno existente recolher o excedente junto, sem código novo, já que
    reverse_stock_for_order() trabalha por SALDO LÍQUIDO por SKU do order_id.
    """
    if quantity <= 0:
        raise ValueError("apply_scan_overage exige quantidade positiva")

    movement_type = order_stock_sign(order)
    detalhe = f", NF previa {expected_qty}" if expected_qty is not None else ""
    quem = f" por {operator_name}" if operator_name else ""
    observation = (
        f"{OVERAGE_TAG} — recebido {quantity} a mais do que a NF {order.nf_number}"
        f"{detalhe}. Registrado na bipagem{quem} (contagem física)."
    )

    # ORM e não SQL puro: o SQLAlchemy grava o NOME do enum ('IN'), que é o
    # rótulo válido em produção. Gravar o .value ('Entrada') estoura
    # InvalidTextRepresentation no Postgres e aborta a transação. Ver CLAUDE.md.
    db.add(models.StockMovement(
        seller_id=order.seller_id,
        sku=sku,
        product_name=product_name or sku,
        movement_date=today_brasilia(),
        movement_type=movement_type,
        quantity=quantity,
        adjusted_quantity=quantity,
        nf_number=order.nf_number,
        nature=order.nature,
        order_id=order.id,
        session_id=order.session_id,
        operator_id=operator_id,
        observation=observation,
    ))

    # NÃO tocar em order.stock_applied_at: a NF continua baixada pelo import.
    # Isto aqui é um movimento ADICIONAL, não uma nova baixa.
    return update_stock_position(
        seller_id=order.seller_id,
        sku=sku,
        product_name=product_name or sku,
        movement_type=movement_type,
        quantity=quantity,
        db=db,
    )


def order_has_scan_overage(order_id: int, db: Session) -> bool:
    """
    Esta NF tem excedente de conferência lançado no estoque?

    Usada para BLOQUEAR a troca de file_type da NF: os endpoints de config
    estornam tudo e re-lançam apenas a quantidade da NF, o que apagaria o
    excedente do estoque em silêncio. Consulta indexada por order_id
    (ix_stock_movements_order_id, criado em 30/07/2026).
    """
    return db.execute(
        text(
            "SELECT 1 FROM stock_movements "
            "WHERE order_id = :oid AND observation LIKE :tag LIMIT 1"
        ),
        {"oid": order_id, "tag": f"{OVERAGE_TAG}%"},
    ).first() is not None


def orders_with_scan_overage(db: Session, order_ids: List[int]) -> List[int]:
    """
    Versão em lote de order_has_scan_overage — devolve os order_ids que têm
    excedente. Uma consulta só (o config de SESSÃO precisa checar a sessão
    inteira; item a item seria o N+1 que já derrubou esta base 3 vezes).
    """
    if not order_ids:
        return []
    stmt = text(
        "SELECT DISTINCT order_id FROM stock_movements "
        "WHERE order_id IN :oids AND observation LIKE :tag"
    ).bindparams(bindparam("oids", expanding=True))
    rows = db.execute(stmt, {"oids": list(order_ids), "tag": f"{OVERAGE_TAG}%"}).fetchall()
    return [r[0] for r in rows]


def orders_missing_product_skus(db: Session, order_ids: List[int]) -> Dict[int, List[str]]:
    """
    Dos pedidos informados, quais têm SKU SEM produto ativo cadastrado no
    seller — e QUAIS SKUs são. Devolve {order_id: [sku, ...]}; pedido que não
    aparece no dicionário está completo.

    Esses pedidos são impossíveis de bipar: o match da bipagem é pelo
    `barcode_seller` do produto, e sem produto não existe barcode — o operador
    levaria erro atrás de erro até desistir e interromper. Por isso ficam fora
    do manuseio até alguém cadastrar o produto (que também destrava a baixa de
    estoque, via release_pending_orders_for_sku).

    ⚠️ O critério é `(seller_id, sku)` no cadastro de produtos, NUNCA o FK
    `OrderItem.product_id`: esse FK é resolvido no import e fica NULO quando o
    produto é cadastrado depois — exatamente o caso que esta função existe pra
    tratar. Usar o FK reporta como "faltando" um SKU que já tem produto.

    UMA consulta agrupada, não uma por pedido — é chamada de tela de lista.
    """
    if not order_ids:
        return {}
    rows = db.execute(text("""
        SELECT oi.order_id, oi.sku
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
         WHERE oi.order_id IN :ids
           AND NOT EXISTS (
                 SELECT 1
                   FROM products p
                  WHERE p.seller_id = o.seller_id
                    AND p.sku = oi.sku
                    AND p.active
           )
    """).bindparams(bindparam("ids", expanding=True)), {"ids": list(order_ids)}).fetchall()

    out: Dict[int, List[str]] = {}
    for order_id, sku in rows:
        out.setdefault(order_id, [])
        if sku not in out[order_id]:
            out[order_id].append(sku)
    for skus in out.values():
        skus.sort()
    return out


def orders_with_discontinued_skus(db: Session, order_ids: List[int]) -> Dict[int, List[str]]:
    """
    Dos pedidos informados, quais têm SKU marcado como DESCONTINUADO
    (13/09/2026) — e QUAIS SKUs são. Devolve {order_id: [sku, ...]}; pedido
    que não aparece no dicionário está completo.

    Mesmo desenho de `orders_missing_product_skus`: essas NFs ficam fora do
    manuseio (a Purpose e outros sellers pediram para tratar o SKU como se
    não existisse mais), e a baixa de estoque delas também fica pendente —
    ver o campo `discontinued_skus` em `evaluate_orders_for_stock`. Reverter
    (apagar a linha em `discontinued_skus`) libera sozinho via
    `release_pending_orders_for_sku`.

    UMA consulta agrupada, não uma por pedido — mesmo motivo do irmão acima.
    """
    if not order_ids:
        return {}
    rows = db.execute(text("""
        SELECT oi.order_id, oi.sku
          FROM order_items oi
          JOIN orders o ON o.id = oi.order_id
         WHERE oi.order_id IN :ids
           AND EXISTS (
                 SELECT 1
                   FROM discontinued_skus d
                  WHERE d.seller_id = o.seller_id
                    AND d.sku = oi.sku
           )
    """).bindparams(bindparam("ids", expanding=True)), {"ids": list(order_ids)}).fetchall()

    out: Dict[int, List[str]] = {}
    for order_id, sku in rows:
        out.setdefault(order_id, [])
        if sku not in out[order_id]:
            out[order_id].append(sku)
    for skus in out.values():
        skus.sort()
    return out


def orders_held_by_inbound(db: Session, order_ids: List[int]) -> Dict[int, str]:
    """
    Das NFs informadas, quais pertencem a um Agendamento de Inbound que AINDA
    NÃO foi recebido (AGENDADO) ou foi CANCELADO (23/10/2026). Devolve
    {order_id: status_do_agendamento}.

    Segunda camada de defesa: com a Opção B essas NFs nem têm sessão e por isso
    nunca aparecem em Manuseios/Scanner. Mesmo assim o servidor recusa bipar por
    id (`blocked_reason="inbound_not_received"`) — não confia só na ausência da
    sessão. Motivo PRÓPRIO: nunca entra em `held_orders` nem se mistura com
    `missing_product`/`discontinued_sku` nos badges.
    """
    if not order_ids:
        return {}
    rows = db.execute(text("""
        SELECT o.id, a.status
          FROM orders o
          JOIN inbound_appointments a ON a.id = o.inbound_appointment_id
         WHERE o.id IN :ids
           AND a.status IN ('AGENDADO', 'CANCELADO')
    """).bindparams(bindparam("ids", expanding=True)), {"ids": list(order_ids)}).fetchall()
    return {r[0]: r[1] for r in rows}


def pending_orders_with_sku(db: Session, seller_id: int, sku: str) -> List:
    """
    NFs deste seller que ainda NÃO baixaram estoque e contêm este SKU.

    É o recorte que o modal de pendências mostra e o único que pode ser
    reescrito com segurança (ver relink_sku_in_pending_orders).
    """
    return db.query(models.Order).options(
        joinedload(models.Order.items),
        joinedload(models.Order.seller),
    ).filter(
        models.Order.seller_id == seller_id,
        models.Order.stock_applied_at.is_(None),
        # Corte de era direto no SQL: sem ele, cadastrar um produto varria as
        # NFs antigas que contêm aquele SKU e rebaixava todas de uma vez, em
        # silêncio — o caminho mais perigoso dos três, porque roda sozinho.
        models.Order.imported_at >= STOCK_ERA_CUTOFF,
        models.Order.status.notin_(STOCK_BLOCKED_STATUSES),
        models.Order.id.in_(
            db.query(models.OrderItem.order_id)
              .filter(models.OrderItem.sku == sku)
              .scalar_subquery()
        ),
    ).all()


def relink_sku_in_pending_orders(
    seller_id: int,
    sku: str,
    target_product,
    db: Session,
    operator_id: Optional[int] = None,
) -> Dict:
    """
    "Esse SKU da NF na verdade é este outro produto" (10/08/2026).

    Reescreve `order_items.sku` das NFs PENDENTES deste seller: o que veio como
    `sku` passa a apontar para o SKU de `target_product`. Existe porque alguns
    sellers cadastram dois SKUs quase idênticos para o mesmo item por
    divergência interna deles — a NF chega com um SKU que não existe no
    cadastro, mas o produto físico existe com outro código.

    ⚠️ SÓ toca em NF que ainda não baixou estoque. NF já baixada tem
    `stock_movements` gravados naquele SKU; reescrever o item deixaria o
    movimento órfão, apontando para um SKU que não está mais no pedido.
    `pending_orders_with_sku` já aplica esse recorte.

    ⚠️ Isto NÃO cria um de-para persistente (decisão do dono do sistema em
    10/08/2026): vale só para as NFs que estão pendentes agora. Se o mesmo SKU
    errado vier num import futuro, ele fica pendente de novo. A tabela de
    de-para (aba `ACERTO SKU` da planilha antiga) continua fora do WMS.

    Se a NF já tiver o SKU de destino nela, as quantidades são SOMADAS numa
    linha só — mesmo comportamento que o import já tem para SKU repetido.

    Devolve {"orders_touched": n, "stock": <relatório de apply_stock_for_orders>}.
    """
    old_sku = str(sku)
    new_sku = target_product.sku

    orders = pending_orders_with_sku(db, seller_id, old_sku)
    touched = 0

    if new_sku != old_sku:
        for order in orders:
            old_items = [it for it in order.items if it.sku == old_sku]
            if not old_items:
                continue

            target_item = next((it for it in order.items if it.sku == new_sku), None)
            if target_item is None:
                # Promove a primeira linha do SKU errado a linha do SKU certo.
                target_item = old_items.pop(0)
                target_item.sku = new_sku
                target_item.product_name = target_product.name or target_item.product_name
            target_item.product_id = target_product.id

            # Sobras (SKU de destino já existia na NF, ou o SKU errado aparecia
            # em mais de uma linha): soma na linha sobrevivente e descarta.
            # `cascade="all, delete-orphan"` em Order.items faz o DELETE.
            for extra in old_items:
                target_item.quantity = (target_item.quantity or 0) + (extra.quantity or 0)
                order.items.remove(extra)

            touched += 1

        # autoflush=False nesta sessão: sem o flush explícito o UPDATE/DELETE
        # dos itens só sairia depois dos INSERTs de movimento.
        db.flush()

    # A coleção em memória já reflete a reescrita, então dá para baixar direto.
    report = apply_stock_for_orders(orders, db, operator_id=operator_id) if orders else {
        "applied": [], "pending": [], "negatives": [], "missing_skus": {}
    }
    return {"orders_touched": touched, "stock": report}


def release_pending_orders_for_sku(
    seller_id: int,
    sku: str,
    db: Session,
    operator_id: Optional[int] = None,
) -> Dict:
    """
    Destrava as NFs que estavam seguradas por falta deste SKU.

    Chamado depois de cadastrar / reativar / renomear o SKU de um produto.
    Só pega NF que ainda não baixou e que não está cancelada/inativa; a
    própria apply_stock_for_orders reavalia se ainda falta alguma coisa
    (outro SKU sem cadastro, transportadora), então NF com mais de uma
    pendência continua segura até a última ser resolvida.
    """
    orders = pending_orders_with_sku(db, seller_id, sku)
    if not orders:
        return {"applied": [], "pending": [], "negatives": [], "missing_skus": {}}
    return apply_stock_for_orders(orders, db, operator_id=operator_id)


def release_pending_orders_for_skus(
    pairs: Set[Tuple[int, str]],
    db: Session,
    operator_id: Optional[int] = None,
) -> Dict:
    """
    Versão em LOTE de release_pending_orders_for_sku — para cadastro em massa
    de produto (colar tabela / upload de Excel), que pode criar de dezenas a
    milhares de SKUs numa chamada só.

    Uma única consulta agrupada para achar as NFs pendentes que citam
    qualquer um dos pares (seller_id, sku), em vez de 1 consulta por SKU
    criado — o mesmo N+1 já corrigido em outros pontos desta base (ver
    CLAUDE.md, seção Performance).
    """
    if not pairs:
        return {"applied": [], "pending": [], "negatives": [], "missing_skus": {}}

    seller_ids = {p[0] for p in pairs}
    skus = {p[1] for p in pairs}

    order_ids = [
        row[0] for row in db.query(models.Order.id).join(
            models.OrderItem, models.OrderItem.order_id == models.Order.id
        ).filter(
            models.Order.stock_applied_at.is_(None),
            models.Order.imported_at >= STOCK_ERA_CUTOFF,
            models.Order.status.notin_(STOCK_BLOCKED_STATUSES),
            models.Order.seller_id.in_(seller_ids),
            models.OrderItem.sku.in_(skus),
        ).distinct().all()
    ]
    if not order_ids:
        return {"applied": [], "pending": [], "negatives": [], "missing_skus": {}}

    orders = db.query(models.Order).options(
        joinedload(models.Order.items),
        joinedload(models.Order.seller),
    ).filter(models.Order.id.in_(order_ids)).all()

    # O IN acima casa por seller_id OU sku separadamente — pode pegar um
    # pedido de outro seller do lote cujo SKU coincide por acaso. Confere o
    # PAR exato antes de reavaliar.
    orders = [o for o in orders if any((o.seller_id, it.sku) in pairs for it in o.items)]
    if not orders:
        return {"applied": [], "pending": [], "negatives": [], "missing_skus": {}}

    return apply_stock_for_orders(orders, db, operator_id=operator_id)


# ══════════════════════════════════════════════════════════════════════════
# SKUS DESCONTINUADOS (13/09/2026)
# ══════════════════════════════════════════════════════════════════════════
# Pedido do dono do sistema: um SKU que a loja parou de vender (ex.: uma
# caneca de edição limitada) some do resumo de estoque (interno e Portal do
# Seller) e passa a ser tratado "como se não existisse mais" em qualquer
# movimentação NOVA — mas a movimentação que já aconteceu (quem comprou,
# quando, de qual NF) continua intacta na aba Movimentações, porque é
# exatamente isso que alguém vai precisar consultar se decidir voltar a
# vender aquele SKU (ou um parecido) daqui a um ano.

def list_discontinued_skus(db: Session, seller_id: int) -> List[Dict]:
    """Lista de gestão: SKUs descontinuados deste seller, mais recentes primeiro."""
    rows = db.query(models.DiscontinuedSku).options(
        joinedload(models.DiscontinuedSku.created_by),
    ).filter(
        models.DiscontinuedSku.seller_id == seller_id,
    ).order_by(models.DiscontinuedSku.discontinued_at.desc()).all()

    return [
        {
            "sku": r.sku,
            "discontinued_at": r.discontinued_at,
            "created_by_name": r.created_by.name if r.created_by else None,
        }
        for r in rows
    ]


def preview_discontinue_skus(db: Session, seller_id: int, raw_skus: List[str]) -> Dict:
    """
    Fase 1 (não grava nada): confere a lista colada contra o que o seller
    tem cadastrado, mostrando o saldo atual de cada SKU válido.

    Regra do dono do sistema: erro de digitação BLOQUEIA o lote inteiro — a
    tela deve marcar a(s) linha(s) inválida(s) e não deixar confirmar até
    corrigir. Por isso `valid` só vem True quando TODOS os SKUs colados
    existem no cadastro do seller.
    """
    skus = [s.strip() for s in raw_skus if s and s.strip()]
    # Preserva a ordem de digitação, remove duplicata da própria colagem.
    seen = set()
    skus_dedup = []
    for s in skus:
        if s not in seen:
            seen.add(s)
            skus_dedup.append(s)

    if not skus_dedup:
        return {"rows": [], "valid": False}

    cadastrados = {
        p.sku for p in db.query(models.Product.sku).filter(
            models.Product.seller_id == seller_id,
            models.Product.sku.in_(skus_dedup),
        ).all()
    }
    positions = {
        p.sku: p.current_stock for p in db.query(
            models.StockPosition.sku, models.StockPosition.current_stock,
        ).filter(
            models.StockPosition.seller_id == seller_id,
            models.StockPosition.sku.in_(skus_dedup),
        ).all()
    }
    already = {
        r[0] for r in db.query(models.DiscontinuedSku.sku).filter(
            models.DiscontinuedSku.seller_id == seller_id,
            models.DiscontinuedSku.sku.in_(skus_dedup),
        ).all()
    }

    rows = []
    all_found = True
    for sku in skus_dedup:
        found = sku in cadastrados
        if not found:
            all_found = False
        rows.append({
            "sku": sku,
            "found": found,
            "current_stock": positions.get(sku, 0) if found else None,
            "already_discontinued": sku in already,
        })

    return {"rows": rows, "valid": all_found}


def confirm_discontinue_skus(
    db: Session,
    seller_id: int,
    raw_skus: List[str],
    created_by_id: Optional[int] = None,
) -> List[str]:
    """
    Fase 2: grava. Chamar SÓ depois que `preview_discontinue_skus` devolveu
    `valid=True` para a mesma lista — revalida aqui de novo (a lista pode ter
    sido forjada) e recusa se algum SKU não existir no seller.

    SKU já descontinuado é ignorado em silêncio (idempotente); não é erro.
    Devolve os SKUs recém-marcados (para o AuditLog de quem chamou).
    """
    preview = preview_discontinue_skus(db, seller_id, raw_skus)
    if not preview["valid"]:
        invalid = [r["sku"] for r in preview["rows"] if not r["found"]]
        raise ValueError(f"SKU(s) não encontrado(s) no seller: {', '.join(invalid)}")

    newly_added = []
    for row in preview["rows"]:
        if row["already_discontinued"]:
            continue
        db.add(models.DiscontinuedSku(
            seller_id=seller_id,
            sku=row["sku"],
            created_by_id=created_by_id,
        ))
        newly_added.append(row["sku"])

    return newly_added


def remove_discontinued_sku(
    db: Session,
    seller_id: int,
    sku: str,
    operator_id: Optional[int] = None,
) -> Dict:
    """
    Reverte: o SKU volta a se comportar normalmente (some da lista, reaparece
    no resumo, aceita movimentação de novo). Chama
    `release_pending_orders_for_sku` depois de apagar a linha — se alguma NF
    ficou pendente SÓ por causa deste SKU, ela baixa/entra no manuseio sozinha,
    igual já acontece ao cadastrar um produto que faltava.
    """
    entry = db.query(models.DiscontinuedSku).filter(
        models.DiscontinuedSku.seller_id == seller_id,
        models.DiscontinuedSku.sku == sku,
    ).first()
    if not entry:
        return {"removed": False, "stock": None}

    db.delete(entry)
    db.flush()

    report = release_pending_orders_for_sku(seller_id, sku, db, operator_id=operator_id)
    return {"removed": True, "stock": report}


def preview_reactivate_skus(db: Session, seller_id: int, raw_skus: List[str]) -> Dict:
    """
    Fase 1 (não grava nada) do REATIVAR em lote — espelha `preview_discontinue_skus`,
    mas confere contra `DiscontinuedSku` em vez de `Product`: aqui o que precisa
    "bater" é o SKU estar atualmente descontinuado, não ter produto cadastrado.

    Mesma regra do dono do sistema: erro de digitação bloqueia o lote inteiro —
    `valid` só vem True quando TODOS os SKUs colados estão descontinuados agora.
    """
    skus = [s.strip() for s in raw_skus if s and s.strip()]
    seen = set()
    skus_dedup = []
    for s in skus:
        if s not in seen:
            seen.add(s)
            skus_dedup.append(s)

    if not skus_dedup:
        return {"rows": [], "valid": False}

    entries = {
        r.sku: r.discontinued_at for r in db.query(
            models.DiscontinuedSku.sku, models.DiscontinuedSku.discontinued_at,
        ).filter(
            models.DiscontinuedSku.seller_id == seller_id,
            models.DiscontinuedSku.sku.in_(skus_dedup),
        ).all()
    }

    rows = []
    all_found = True
    for sku in skus_dedup:
        found = sku in entries
        if not found:
            all_found = False
        rows.append({
            "sku": sku,
            "found": found,
            "discontinued_at": entries.get(sku),
        })

    return {"rows": rows, "valid": all_found}


def confirm_reactivate_skus(
    db: Session,
    seller_id: int,
    raw_skus: List[str],
    operator_id: Optional[int] = None,
) -> List[str]:
    """
    Fase 2 do REATIVAR em lote: revalida do zero (a lista pode ter sido
    forjada) e recusa o lote inteiro se algum SKU não estiver descontinuado.
    Reaproveita `remove_discontinued_sku` por SKU — mesma reversão do botão
    individual (apaga a linha e libera NF pendente por causa dele).

    Devolve os SKUs efetivamente reativados (para o AuditLog do lote).
    """
    preview = preview_reactivate_skus(db, seller_id, raw_skus)
    if not preview["valid"]:
        invalid = [r["sku"] for r in preview["rows"] if not r["found"]]
        raise ValueError(f"SKU(s) não descontinuado(s) no seller: {', '.join(invalid)}")

    reactivated = []
    for row in preview["rows"]:
        result = remove_discontinued_sku(db, seller_id, row["sku"], operator_id=operator_id)
        if result["removed"]:
            reactivated.append(row["sku"])

    return reactivated


def reverse_stock_for_order(
    order,
    db: Session,
    observation: str,
    operator_id: Optional[int] = None,
) -> int:
    """
    Estorna o estoque de UMA NF e limpa stock_applied_at.

    Trabalha pelo SALDO LÍQUIDO por SKU (soma das entradas menos as saídas de
    todos os movimentos deste order_id), criando um movimento no sentido
    oposto para zerar. Isso é correto independente de quantos ciclos de
    baixa/estorno/reativação a NF já teve, e nunca edita ou apaga o movimento
    original — os dois lados ficam auditáveis.

    Devolve quantos SKUs foram estornados (0 = havia movimento mas o saldo já
    era zero — reversão legítima, sem nada a fazer).

    Devolve -1 quando NÃO existe nenhum movimento vinculado a este order_id —
    NF órfã (ex: vínculo perdido numa reconciliação de estoque a partir de
    planilha externa). Nesse caso NÃO zera stock_applied_at: não sabemos se a
    NF está ou não refletida no estoque atual, e zerar às cegas habilitaria
    uma baixa duplicada se algo tentar reaplicar estoque para ela depois.
    Quem chama deve tratar esse caso mostrando aviso para conferência manual,
    em vez de assumir que o estorno funcionou.
    """
    # ⚠️ CAST(... AS TEXT) é obrigatório: em produção movement_type é um ENUM
    # NATIVO do Postgres, e comparar a coluna direto com 'Entrada' (que não é
    # rótulo válido do tipo) estoura InvalidTextRepresentation e ABORTA a
    # transação inteira. O SQLite aceitaria sem reclamar — teste local não pega.
    # Os dois formatos convivem no banco por razões históricas (ver CLAUDE.md).
    rows = db.execute(text("""
        SELECT sku,
               MAX(product_name) AS product_name,
               SUM(CASE WHEN CAST(movement_type AS TEXT) IN ('IN', 'Entrada') THEN quantity ELSE 0 END) AS total_in,
               SUM(CASE WHEN CAST(movement_type AS TEXT) IN ('IN', 'Entrada') THEN 0 ELSE quantity END) AS total_out
          FROM stock_movements
         WHERE order_id = :oid
         GROUP BY sku
    """), {"oid": order.id}).fetchall()

    if not rows:
        return -1

    reversed_count = 0
    for row in rows:
        sku = row[0]
        product_name = row[1] or sku
        net = (row[2] or 0) - (row[3] or 0)
        if net == 0:
            continue
        # net > 0 → a NF somou estoque; estorno subtrai. E vice-versa.
        reverse_type = models.MovementType.OUT if net > 0 else models.MovementType.IN
        quantity = abs(net)

        db.add(models.StockMovement(
            seller_id=order.seller_id,
            sku=sku,
            product_name=product_name,
            movement_date=today_brasilia(),
            movement_type=reverse_type,
            quantity=quantity,
            adjusted_quantity=quantity,
            nf_number=order.nf_number,
            nature=order.nature,
            order_id=order.id,
            session_id=order.session_id,
            operator_id=operator_id,
            observation=observation,
        ))
        update_stock_position(
            seller_id=order.seller_id,
            sku=sku,
            product_name=product_name,
            movement_type=reverse_type,
            quantity=quantity,
            db=db,
        )
        reversed_count += 1

    # Controle de Vencimentos — Fase 3 (03/11/2026). Estorno das alocações
    # FEFO: devolve às linhas originais via `data_copiada`, recria quando a
    # linha de origem foi apagada/editada. Encapsulado — nunca derruba o
    # estorno de estoque.
    try:
        from . import expiry_hooks
        expiry_hooks.reverse_fefo_for_order(db, order=order, operator_id=operator_id)
    except Exception:
        pass

    order.stock_applied_at = None
    return reversed_count


def update_stock_position(
    seller_id: int,
    sku: str,
    product_name: str,
    movement_type: models.MovementType,
    quantity: int,
    db: Session,
) -> models.StockPosition:
    """
    Atualiza (ou cria) a posição atual de estoque para um seller+SKU.
    """
    position = db.query(models.StockPosition).filter(
        models.StockPosition.seller_id == seller_id,
        models.StockPosition.sku == sku,
    ).first()

    if not position:
        position = models.StockPosition(
            seller_id=seller_id,
            sku=sku,
            product_name=product_name,
            initial_stock=0,
            total_in=0,
            total_out=0,
            current_stock=0,
        )
        db.add(position)
        # A sessão usa autoflush=False: sem o flush, esta posição continuaria
        # apenas na memória e a próxima chamada para o MESMO sku não a
        # encontraria na query acima — criando uma segunda posição e violando
        # a unique (seller_id, sku) no commit. Acontece sempre que um SKU tem
        # mais de uma movimentação no mesmo lote (import de histórico, ou o
        # mesmo SKU em dois pedidos da mesma sessão de bipagem).
        db.flush()

    # ⚠️ SOMA ATÔMICA NO BANCO (16/09/2026) — não voltar para `position.total_out += q`.
    # Ler o saldo em Python, somar e regravar o valor absoluto perdia baixa quando
    # duas transações tocavam o mesmo SKU ao mesmo tempo (lost update): o modal de
    # transportadora pós-import mandava um PATCH por NF em paralelo e a tela chegou
    # a mostrar 66 saídas a menos que as movimentações (Mineraux). Aqui o banco soma
    # sobre o valor que está gravado e trava a linha até o commit — a segunda
    # transação espera e soma em cima da primeira.
    d_in = quantity if movement_type == models.MovementType.IN else 0
    d_out = 0 if movement_type == models.MovementType.IN else quantity
    t = models.StockPosition.__table__
    new_stock = (
        func.coalesce(t.c.initial_stock, 0) + func.coalesce(t.c.total_in, 0) + d_in
        - func.coalesce(t.c.total_out, 0) - d_out
    )
    db.execute(
        t.update().where(t.c.id == position.id).values(
            total_in=func.coalesce(t.c.total_in, 0) + d_in,
            total_out=func.coalesce(t.c.total_out, 0) + d_out,
            current_stock=new_stock,
            level=case(
                (new_stock > 600, "ALTO"),
                (new_stock > 300, "MÉDIO"),
                else_="BAIXO",
            ),
            updated_at=now_brasilia(),
        )
    )
    # Devolve o objeto com os valores que ficaram gravados, sem marcá-lo como
    # alterado — senão o flush do ORM regravaria total_in/total_out por cima.
    row = db.execute(
        select(t.c.total_in, t.c.total_out, t.c.current_stock, t.c.level, t.c.updated_at)
        .where(t.c.id == position.id)
    ).one()
    for col, val in zip(("total_in", "total_out", "current_stock", "level", "updated_at"), row):
        set_committed_value(position, col, val)

    if not position.product_name:
        position.product_name = product_name

    return position


def get_stock_report(seller_id: int, db: Session) -> List[Dict]:
    """
    Gera relatório de estoque para um seller.
    Retorna a visão completa de posições de estoque.

    ⚠️ SKU descontinuado (13/09/2026) NUNCA aparece aqui — nem no Estoque
    interno nem no Portal do Seller, que leem os dois desta mesma função. A
    movimentação dele continua intacta em `stock_movements`; só o resumo
    esconde.
    """
    discontinued_skus = {
        r[0] for r in db.query(models.DiscontinuedSku.sku).filter(
            models.DiscontinuedSku.seller_id == seller_id,
        ).all()
    }

    positions = db.query(models.StockPosition).filter(
        models.StockPosition.seller_id == seller_id,
    ).order_by(models.StockPosition.sku).all()

    if discontinued_skus:
        positions = [p for p in positions if p.sku not in discontinued_skus]

    sixty_days_ago = today_brasilia() - timedelta(days=60)

    # Pré-carrega saídas dos últimos 60 dias via SQL raw (suporta valores legados 'OUT'/'Saída').
    # CAST obrigatório: movement_type é ENUM nativo no PostgreSQL e comparar com
    # 'Saída' dispara InvalidTextRepresentation (o UPPER também não aceita enum).
    out_rows = db.execute(
        text("""
            SELECT sku, SUM(quantity) as total
            FROM stock_movements
            WHERE seller_id = :sid
              AND UPPER(CAST(movement_type AS VARCHAR)) IN ('OUT','S','SAIDA','SAÍDA')
              AND movement_date >= :cutoff
            GROUP BY sku
        """),
        {"sid": seller_id, "cutoff": str(sixty_days_ago)},
    ).fetchall()
    out_60d_map = {r.sku: (r.total or 0) for r in out_rows}

    # Valor unitário informado pelo seller (Portal, 07/10/2026): UMA consulta
    # agrupada por seller, nunca por SKU. NULL = sem valor; 0 é valor válido.
    value_map = {
        sku_v: val for sku_v, val in db.query(
            models.Product.sku, models.Product.seller_unit_value,
        ).filter(
            models.Product.seller_id == seller_id,
            models.Product.active == True,  # noqa: E712
            models.Product.seller_unit_value.isnot(None),
        ).all()
    }

    result = []
    for p in positions:
        sv = value_map.get(p.sku)
        seller_unit_value = round(float(sv), 2) if sv is not None else None
        # Saldo negativo não vira valor (some da soma); saldo zero dá 0,00.
        total_value = (
            round(float(sv) * p.current_stock, 2)
            if sv is not None and (p.current_stock or 0) >= 0 else None
        )
        # Média de saídas nos últimos 60 dias
        out_60d = out_60d_map.get(p.sku, 0)
        avg_daily = round(out_60d / 60, 2)
        days_projection = round(p.current_stock / avg_daily) if avg_daily > 0 else None

        result.append({
            "sku": p.sku,
            "product_name": p.product_name,
            "initial_stock": p.initial_stock,
            "total_in": p.total_in,
            "total_out": p.total_out,
            "current_stock": p.current_stock,
            "unit_value": p.unit_value,
            "seller_unit_value": seller_unit_value,
            "total_value": total_value,
            "level": p.level,
            "supply_type": p.supply_type,
            "updated_at": p.updated_at.strftime("%d/%m/%Y %H:%M") if p.updated_at else None,
            "avg_daily_sales_60d": avg_daily,
            "days_projection": days_projection,
        })
    return result


def get_stock_period_totals(
    seller_id: int, periods: List[Tuple[date, date]], db: Session,
) -> Dict[str, Dict[str, int]]:
    """
    Entradas e saídas por SKU somadas SÓ nos períodos pedidos, mais o `net_after`
    (entradas - saídas lançadas DEPOIS do último dia). Uma consulta agrupada.

    Saldo no fim do período = saldo de hoje - net_after. Parte do saldo atual (e
    não da soma desde o início) para incluir o estoque inicial, que não é
    movimentação, e bater sempre com a tela sem filtro.

    `periods`: intervalos (de, até) inclusivos, ordenados e sem sobreposição.
    """
    # CAST: movement_type é ENUM nativo no PostgreSQL (ver get_stock_report).
    mt = "UPPER(CAST(movement_type AS VARCHAR))"
    is_in = f"{mt} IN ('IN','E','ENTRADA')"
    is_out = f"{mt} IN ('OUT','S','SAIDA','SAÍDA')"
    in_period = " OR ".join(
        f"(movement_date >= :f{i} AND movement_date <= :t{i})" for i in range(len(periods))
    )
    params: Dict[str, object] = {
        "sid": seller_id, "start": str(periods[0][0]), "last": str(periods[-1][1]),
    }
    for i, (d_from, d_to) in enumerate(periods):
        params[f"f{i}"] = str(d_from)
        params[f"t{i}"] = str(d_to)
    rows = db.execute(
        text(f"""
            SELECT sku,
              SUM(CASE WHEN ({in_period}) AND {is_in}  THEN quantity ELSE 0 END) AS qty_in,
              SUM(CASE WHEN ({in_period}) AND {is_out} THEN quantity ELSE 0 END) AS qty_out,
              SUM(CASE WHEN movement_date > :last AND {is_in}  THEN quantity
                       WHEN movement_date > :last AND {is_out} THEN -quantity
                       ELSE 0 END) AS net_after
            FROM stock_movements
            WHERE seller_id = :sid AND movement_date >= :start
            GROUP BY sku
        """),
        params,
    ).fetchall()
    return {
        r.sku: {
            "total_in": int(r.qty_in or 0),
            "total_out": int(r.qty_out or 0),
            "net_after": int(r.net_after or 0),
        }
        for r in rows
    }


def get_sku_history(seller_id: int, sku: str, db: Session, days: int = 90) -> dict:
    """
    Retorna histórico de movimentações de um SKU para popup de análise no frontend.
    Inclui: gráfico diário de saídas/entradas, média de vendas 60d, projeção de duração.
    """
    start_date = today_brasilia() - timedelta(days=days)
    sixty_days_ago = today_brasilia() - timedelta(days=60)


    # Raw SQL para evitar falha do ORM com valores legados ('IN'/'OUT')
    rows = db.execute(
        text("""
            SELECT movement_date, movement_type, quantity
            FROM stock_movements
            WHERE seller_id = :seller_id
              AND sku = :sku
              AND movement_date >= :start_date
            ORDER BY movement_date
        """),
        {"seller_id": seller_id, "sku": sku, "start_date": str(start_date)},
    ).fetchall()

    # Converte rows para objetos simples com movement_type normalizado
    movements = [
        {
            "movement_date": date.fromisoformat(r.movement_date) if isinstance(r.movement_date, str) else r.movement_date,
            "movement_type": _normalize_movement_type(r.movement_type),
            "quantity": r.quantity,
        }
        for r in rows
    ]

    # Posição atual
    position = db.query(models.StockPosition).filter(
        models.StockPosition.seller_id == seller_id,
        models.StockPosition.sku == sku,
    ).first()
    current_stock = position.current_stock if position else 0
    product_name = position.product_name if position else sku

    # Agrega por dia
    daily_agg: Dict[str, dict] = {}
    for m in movements:
        d = m["movement_date"].strftime("%d/%m") if m["movement_date"] else "?"
        if d not in daily_agg:
            daily_agg[d] = {"date": d, "saidas": 0, "entradas": 0}
        if m["movement_type"] == models.MovementType.OUT:
            daily_agg[d]["saidas"] += m["quantity"]
        else:
            daily_agg[d]["entradas"] += m["quantity"]

    chart_data = list(daily_agg.values())

    # Métricas
    total_out_60d = sum(
        m["quantity"] for m in movements
        if m["movement_type"] == models.MovementType.OUT
        and m["movement_date"] and m["movement_date"] >= sixty_days_ago
    )
    total_in_60d = sum(
        m["quantity"] for m in movements
        if m["movement_type"] == models.MovementType.IN
        and m["movement_date"] and m["movement_date"] >= sixty_days_ago
    )
    total_sales = sum(m["quantity"] for m in movements if m["movement_type"] == models.MovementType.OUT)
    avg_daily = round(total_out_60d / 60, 2)
    days_remaining = round(current_stock / avg_daily) if avg_daily > 0 else None

    return {
        "sku": sku,
        "product_name": product_name,
        "current_stock": current_stock,
        "avg_daily_sales_60d": avg_daily,
        "total_sales_period": total_sales,
        "total_in_60d": total_in_60d,
        "days_remaining": days_remaining,
        "chart_data": chart_data,
        "period_days": days,
    }


def export_stock_to_csv(seller_id: int, db: Session, output_dir: str) -> Optional[str]:
    """
    Exporta estoque para CSV organizado por seller/data.
    """
    seller = db.query(models.Seller).filter(models.Seller.id == seller_id).first()
    seller_name = seller.trade_name if seller else f"seller_{seller_id}"

    today = today_brasilia()
    output_subdir = os.path.join(
        output_dir,
        seller_name.replace(" ", "_"),
        today.strftime("%Y%m%d"),
    )
    os.makedirs(output_subdir, exist_ok=True)

    output_path = os.path.join(output_subdir, "estoque.csv")
    positions = get_stock_report(seller_id, db)

    if not positions:
        return None

    with open(output_path, "w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=list(positions[0].keys()))
        writer.writeheader()
        writer.writerows(positions)

    return output_path


def export_movements_to_csv(
    seller_id: int,
    db: Session,
    output_dir: str,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> str:
    """
    Exporta movimentações de estoque para CSV de auditoria.
    """
    seller = db.query(models.Seller).filter(models.Seller.id == seller_id).first()
    seller_name = seller.trade_name if seller else f"seller_{seller_id}"

    # Raw SQL para evitar falha do ORM com valores legados ('IN'/'OUT')
    conds = ["seller_id = :seller_id"]
    params: dict = {"seller_id": seller_id}
    if start_date:
        conds.append("movement_date >= :start_date")
        params["start_date"] = str(start_date)
    if end_date:
        conds.append("movement_date <= :end_date")
        params["end_date"] = str(end_date)

    where_clause = " AND ".join(conds)
    movements = db.execute(
        text(
            "SELECT movement_date, movement_type, sku, product_name, quantity,"
            " nf_number, nature, observation, created_at"
            " FROM stock_movements"
            " WHERE " + where_clause +
            " ORDER BY movement_date, sku"
        ),
        params,
    ).fetchall()

    today = today_brasilia()
    output_subdir = os.path.join(
        output_dir,
        seller_name.replace(" ", "_"),
        today.strftime("%Y%m%d"),
    )
    os.makedirs(output_subdir, exist_ok=True)
    output_path = os.path.join(output_subdir, "movimentacoes.csv")

    with open(output_path, "w", newline="", encoding="utf-8-sig") as f:
        writer = csv.writer(f)
        writer.writerow([
            "Data", "Tipo", "SKU", "Produto", "Quantidade",
            "NF", "Natureza", "Observacao", "Criado em"
        ])
        for m in movements:
            raw_mt = m.movement_type or ""
            mt = _MT_NORM.get(raw_mt.upper(), models.MovementType.OUT).value
            # movement_date é string YYYY-MM-DD vindo do SQL raw
            md = m.movement_date or ""
            if md and not isinstance(md, str):
                md = md.strftime("%d/%m/%Y")
            elif md:
                try:
                    md = date.fromisoformat(md).strftime("%d/%m/%Y")
                except ValueError:
                    pass
            ca = m.created_at or ""
            if ca and not isinstance(ca, str):
                ca = ca.strftime("%d/%m/%Y %H:%M:%S")
           