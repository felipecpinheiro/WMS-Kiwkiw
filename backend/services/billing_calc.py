"""
WMS Kiwkiw - Cálculo de faturamento (módulo ÚNICO)
==================================================
Reescrita de 31/08/2026. Toda a matemática do faturamento novo mora aqui:
a listagem do fechamento, o PDF, o Excel e o consolidado consomem este módulo.

Base das listas (decisão do dono do sistema):
  - NFs de SAÍDA (`file_type` != entrada; NULL conta como saída)
  - qualquer status EXCETO `cancelled`
  - `for_billing` verdadeiro (NULL conta como verdadeiro)
  - `imported_at` dentro do mês de referência, em horário de Brasília

Nada aqui toca em estoque.
"""

from __future__ import annotations

import json
import re
from calendar import monthrange
from datetime import datetime
from typing import Optional

from sqlalchemy import func, or_
from sqlalchemy.orm import Session, joinedload

from .. import models
from ..models import FileType, OrderStatus
from . import order_boxes


# Unificação de 01/09/2026: TODOS estes parâmetros vivem só em
# `billing_seller_params` (fonte única). Mês aberto e a aba Comercial de Sellers
# leem/gravam o mesmo registro; ao fechar o mês, os valores são copiados para o
# snapshot em `billing_monthly_closings` e congelados. `valor_segurado` e
# `cubagem_m3` entraram aqui na mesma virada (deixaram de ser override por mês).
PARAM_FIELDS = (
    "preco_unitario", "min_pedidos", "manuseio_b2b", "valor_caixa_b2b",
    "adic_produto_b2b", "franquia_produtos_b2b",
    "limite_itens_b2b", "tipos_caixa_inclusos", "cota_caixas_mes",
    "franquia_m3", "preco_m3", "seguro_incluso", "aliquota_seguro",
    "armazenagem_inclusa", "valor_segurado", "cubagem_m3",
    # Cobrança por faixa de pedidos B2C (09/09/2026): toggle + JSON de faixas.
    "usar_faixas_pedidos", "faixas_pedidos",
    # Mínimo do plano em R$ (01/10/2026): até `min_pedidos` NFs B2C cobra este valor.
    "valor_minimo_b2c",
    # Recebimentos de carga (23/10/2026): franquia e valor por recebimento acima dela.
    "franquia_recebimentos", "valor_recebimento",
    # SKUs com saldo (30/11/2026): franquia e valor por SKU acima dela.
    "franquia_skus", "valor_sku_adicional",
)

# Primeiro mês em que a cobrança por SKU vale (decisão do dono).
# Meses anteriores não cobram, mesmo em aberto.
SKU_CHARGE_START = "2026-11"

DEFAULT_PARAMS = {
    "preco_unitario": 0.0, "min_pedidos": 0, "manuseio_b2b": 0.0,
    "valor_caixa_b2b": 0.0, "adic_produto_b2b": 0.0, "franquia_produtos_b2b": 15,
    "limite_itens_b2b": 0,
    "tipos_caixa_inclusos": "", "cota_caixas_mes": 0, "franquia_m3": 0.0,
    "preco_m3": 0.0, "seguro_incluso": False, "aliquota_seguro": 0.30,
    "armazenagem_inclusa": False, "valor_segurado": 0.0, "cubagem_m3": 0.0,
    "usar_faixas_pedidos": False, "faixas_pedidos": "",
    "valor_minimo_b2c": 0.0,
    "franquia_recebimentos": 0, "valor_recebimento": 0.0,
    "franquia_skus": 0, "valor_sku_adicional": 0.0,
}


def r2(x: float) -> float:
    return round(float(x or 0.0) + 1e-9, 2)


# ── janela do mês ─────────────────────────────────────────────────────────────

def month_range(ref_month: str) -> tuple[datetime, datetime]:
    """('YYYY-MM') -> (primeiro instante, último instante) naive Brasília."""
    year, mon = (int(p) for p in ref_month.split("-"))
    last_day = monthrange(year, mon)[1]
    start = datetime(year, mon, 1, 0, 0, 0)
    end = datetime(year, mon, last_day, 23, 59, 59, 999999)
    return start, end


def next_ref_month(ref_month: str) -> str:
    year, mon = (int(p) for p in ref_month.split("-"))
    mon += 1
    if mon == 13:
        mon, year = 1, year + 1
    return f"{year:04d}-{mon:02d}"


def prev_ref_month(ref_month: str) -> str:
    year, mon = (int(p) for p in ref_month.split("-"))
    mon -= 1
    if mon == 0:
        mon, year = 12, year - 1
    return f"{year:04d}-{mon:02d}"


_RM_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


def reajuste_alerta(inicio_contrato: str, ref_month: str) -> Optional[dict]:
    """Aviso de reajuste: dispara quando `ref_month` cai no MESMO mês do ano em
    que o contrato começou, num ano posterior. Devolve {mes_inicio, anos} ou None.
    """
    inicio = (inicio_contrato or "").strip()
    if not _RM_RE.match(inicio) or not _RM_RE.match(ref_month or ""):
        return None
    iy, im = int(inicio[:4]), int(inicio[5:7])
    ry, rm = int(ref_month[:4]), int(ref_month[5:7])
    if rm != im or ry <= iy:
        return None
    return {"mes_inicio": inicio, "anos": ry - iy}


# ── caixas ───────────────────────────────────────────────────────────────────

# Lista canônica — repetida em todo o sistema (Scanner, faturamento, cadastro
# do seller). A ordem é a de exibição.
# 13/09/2026: "Própria" (genérica) foi desdobrada em 4 caixas próprias por
# tamanho — o histórico anterior a essa data continua com "Própria" solta em
# `Order.box_used`, sem backfill (mesma decisão de 01/09 pras demais caixas).
CANONICAL_BOXES = [
    "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11",
    "Saco de Embarque",
    "Própria PP", "Própria P", "Própria M", "Própria G", "Própria GG", "Próprio Saco de Embarque",
    "B2B 1", "B2B 2",   # 14/12/2026 — caixas próprias; o nome NÃO torna a NF B2B
]

# Caixas que o próprio seller envia (viram também um "insumo" travado — ver
# services/supply_calc.py). Usado só para identificar o grupo; a cor/tooltip
# do botão no Scanner fica no frontend (PROPRIO_BOXES em api.ts).
PROPRIO_BOXES = ["Própria PP", "Própria P", "Própria M", "Própria G", "Própria GG", "Próprio Saco de Embarque",
                 "B2B 1", "B2B 2"]


def normaliza_box(raw) -> Optional[str]:
    """Converte o texto de `Order.box_used` numa chave canônica de caixa.

    Checa correspondência EXATA contra `CANONICAL_BOXES` primeiro. Antes disso
    era só reconhecimento livre por prefixo ("pró"/"pro"/"propr" -> "Própria"),
    o que colapsaria as 4 caixas próprias novas (todas começam com "pró") numa
    bucket só. O reconhecimento livre abaixo fica só para texto legado
    anterior à padronização (pré-01/09/2026), que não tinha tamanho.
    """
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    if s in CANONICAL_BOXES:
        return s
    low = s.lower()
    if low.startswith("pró") or low.startswith("pro") or "propr" in low:
        return "Própria"
    if "saco" in low or "sacola" in low or "embarque" in low:
        return "Saco de Embarque"
    m = re.search(r"\d+", s)
    return m.group(0) if m else s


def parse_grupo_a(txt: str) -> set[str]:
    """Lista de caixas inclusas (grupo A). Aceita o formato novo (canônicas
    separadas por vírgula) e o antigo ("1,2" / texto livre com "própria")."""
    if not txt:
        return set()
    out: set[str] = set()
    for part in str(txt).split(","):
        # Canônica exata primeiro: "B2B 1" tem números no nome e viraria as
        # caixas 2 e 1 da Kiwkiw.
        if part.strip() in CANONICAL_BOXES:
            out.add(part.strip())
            continue
        nums = re.findall(r"\d+", part)
        if nums:
            out.update(nums)            # "10" -> {"10"}, legado "1 2" -> {"1","2"}
        else:
            nb = normaliza_box(part)
            if nb:
                out.add(nb)
    return out


# ── parâmetros ───────────────────────────────────────────────────────────────

def params_from_obj(obj) -> dict:
    # getattr com fallback: coluna aditiva pode não existir num registro antigo
    # até a migração leve rodar.
    return {f: getattr(obj, f, DEFAULT_PARAMS[f]) for f in PARAM_FIELDS}


def default_params_for_seller(db: Session, seller_id: int) -> dict:
    row = db.query(models.BillingSellerParams).filter(
        models.BillingSellerParams.seller_id == seller_id
    ).first()
    if row:
        return params_from_obj(row)
    return dict(DEFAULT_PARAMS)


def prefill_params(db: Session, seller_id: int, ref_month: str) -> dict:
    """
    Parâmetros de um mês aberto = SEMPRE o default do seller (fonte única desde
    01/09/2026). Não há mais "puxa do mês anterior": todo mês aberto reflete o
    registro `billing_seller_params` ao vivo. `ref_month` fica na assinatura só
    por compatibilidade com os chamadores.
    """
    return default_params_for_seller(db, seller_id)


# ── faixa de pedidos B2C ─────────────────────────────────────────────────────

def parse_faixas(txt) -> list[dict]:
    """JSON de faixas -> lista ordenada por `de`, limpa. Defensivo: lixo -> []."""
    if not txt:
        return []
    try:
        raw = json.loads(txt) if isinstance(txt, str) else txt
    except (ValueError, TypeError):
        return []
    out: list[dict] = []
    for item in raw or []:
        try:
            de = int(item["de"])
            ate = int(item["ate"])
            preco = float(item["preco"])
        except (KeyError, TypeError, ValueError):
            continue
        if de < 1 or ate < de or preco < 0:
            continue
        out.append({"de": de, "ate": ate, "preco": r2(preco)})
    out.sort(key=lambda f: f["de"])
    return out


def faixa_para_contagem(n_b2c: int, faixas: list[dict]):
    """(preco_por_pedido, qtd_cobrada, faixa) para a contagem de NFs B2C.

    - abaixo da 1ª faixa  -> preço da 1ª, qtd = `de` da 1ª (piso)
    - dentro de uma faixa -> preço dela,  qtd = n_b2c
    - acima da última     -> preço da última, qtd = n_b2c (todos ao preço da última)
    - sem faixas          -> (None, n_b2c, None)
    """
    if not faixas:
        return None, n_b2c, None
    first, last = faixas[0], faixas[-1]
    if n_b2c < first["de"]:
        return first["preco"], first["de"], first
    for f in faixas:
        if f["de"] <= n_b2c <= f["ate"]:
            return f["preco"], n_b2c, f
    return last["preco"], n_b2c, last


# ── NFs do mês ───────────────────────────────────────────────────────────────

def list_month_receipts(db: Session, seller_id: int, ref_month: str) -> list[dict]:
    """
    Recebimentos de carga do seller no mês (Agendamento de Inbound, 23/10/2026).

    Conta 1 POR AGENDAMENTO que virou Recebido (`received_at` dentro do mês, em
    horário de Brasília — a coluna já é gravada em `now_brasilia`). Recebido não
    tem desfazer e não cancela, então a contagem só cresce. Sem estoque aqui.
    """
    start, end = month_range(ref_month)
    appts = (
        db.query(models.InboundAppointment)
        .options(joinedload(models.InboundAppointment.nfs))
        .filter(
            models.InboundAppointment.seller_id == seller_id,
            models.InboundAppointment.received_at.isnot(None),
            models.InboundAppointment.received_at >= start,
            models.InboundAppointment.received_at <= end,
        )
        .order_by(models.InboundAppointment.received_at.asc(), models.InboundAppointment.id.asc())
        .all()
    )
    return [{
        "id": a.id,
        "received_at": a.received_at.isoformat() if a.received_at else None,
        "scheduled_date": a.scheduled_date.isoformat() if a.scheduled_date else None,
        "period": a.period,
        "nfs": sorted(n.nf_number for n in a.nfs if n.active),
    } for a in appts]


def receipts_charge(params: dict, qtd: int) -> dict:
    """adicional = max(0, qtd - franquia) x valor. Exatamente na franquia = 0."""
    franquia = int(params.get("franquia_recebimentos") or 0)
    valor = float(params.get("valor_recebimento") or 0.0)
    return {"qtd": int(qtd), "franquia": franquia, "valor_unit": r2(valor),
            "adicional": r2(max(0, int(qtd) - franquia) * valor)}


# ── SKUs com saldo ───────────────────────────────────────────────────────────

def skus_apply(ref_month: str) -> bool:
    return ref_month >= SKU_CHARGE_START


def count_billable_skus(db: Session, seller_ids: Optional[list[int]] = None) -> dict[int, int]:
    """{seller_id: nº de SKUs cobráveis} AGORA: saldo diferente de zero na posição
    de estoque (positivo ou negativo) e não descontinuado. Não olha o cadastro de
    produtos. Seller sem nenhum não aparece.

    Regra do dono desde 01/12/2026 (antes contava produtos cadastrados). É a mesma
    contagem da coluna "SKUs" da tela de Sellers. Vale o saldo do momento: mês
    aberto usa o de agora e o fechamento congela.
    """
    discontinued = (
        db.query(models.DiscontinuedSku.id)
        .filter(
            models.DiscontinuedSku.seller_id == models.StockPosition.seller_id,
            models.DiscontinuedSku.sku == models.StockPosition.sku,
        )
        .exists()
    )
    q = (
        db.query(models.StockPosition.seller_id, func.count(models.StockPosition.id))
        .filter(models.StockPosition.current_stock != 0, ~discontinued)
    )
    if seller_ids is not None:
        q = q.filter(models.StockPosition.seller_id.in_(seller_ids or [-1]))
    return {sid: int(n) for sid, n in q.group_by(models.StockPosition.seller_id).all()}


def skus_charge(params: dict, qtd: int) -> dict:
    """adicional = (qtd - franquia) x valor, quando positivo. Na franquia = 0."""
    franquia = int(params.get("franquia_skus") or 0)
    valor = float(params.get("valor_sku_adicional") or 0.0)
    return {"qtd": int(qtd), "franquia": franquia, "valor_unit": r2(valor),
            "adicional": r2(max(0, int(qtd) - franquia) * valor)}


def no_skus_charge() -> dict:
    """Mês sem a cobrança (anterior a 11/2026 ou fechado antes da regra)."""
    return {"qtd": 0, "franquia": 0, "valor_unit": 0.0, "adicional": 0.0}


def list_month_orders(db: Session, seller_id: int, ref_month: str) -> list[models.Order]:
    start, end = month_range(ref_month)
    return (
        db.query(models.Order)
        .options(joinedload(models.Order.items), joinedload(models.Order.boxes))
        .filter(
            models.Order.seller_id == seller_id,
            models.Order.imported_at >= start,
            models.Order.imported_at <= end,
            models.Order.status != OrderStatus.CANCELLED,
            or_(models.Order.file_type.is_(None),
                models.Order.file_type != FileType.IMPORT),
            or_(models.Order.for_billing.is_(None),
                models.Order.for_billing == True),  # noqa: E712
        )
        .order_by(models.Order.imported_at.asc(), models.Order.id.asc())
        .all()
    )


def order_qty(order: models.Order) -> int:
    return sum(int(it.quantity or 0) for it in order.items)


def order_items_brief(order: models.Order) -> list[dict]:
    return [
        {"sku": it.sku, "name": it.product_name, "quantity": int(it.quantity or 0)}
        for it in order.items
    ]


def classify(order: models.Order, params: dict, override: Optional[str]) -> str:
    if override in ("b2c", "b2b"):
        return override
    lim = int(params.get("limite_itens_b2b") or 0)
    if lim > 0 and order_qty(order) >= lim:
        return "b2b"
    return "b2c"


# ── cálculo ao vivo ──────────────────────────────────────────────────────────

def compute_live(
    db: Session,
    seller_id: int,
    ref_month: str,
    params: dict,
    cubagem_m3: float,
    valor_segurado: float,
    overrides: dict[int, dict],
    adjustments: list[dict],
    box_prices: dict[str, Optional[float]],
) -> dict:
    orders = list_month_orders(db, seller_id, ref_month)
    grupo_a = parse_grupo_a(params.get("tipos_caixa_inclusos") or "")
    preco_unit = float(params.get("preco_unitario") or 0.0)
    mb2b = float(params.get("manuseio_b2b") or 0.0)
    cb2b = float(params.get("valor_caixa_b2b") or 0.0)
    apb2b = float(params.get("adic_produto_b2b") or 0.0)
    fpb2b = int(params.get("franquia_produtos_b2b") or 0)
    cota = int(params.get("cota_caixas_mes") or 0)

    # canal por NF
    channels: dict[int, str] = {}
    for o in orders:
        ov = overrides.get(o.id) or {}
        channels[o.id] = classify(o, params, ov.get("channel_override"))

    # Cobrança por faixa de pedidos B2C: a faixa é escolhida pela contagem de
    # NFs B2C do mês e define o "manuseio" (preço por pedido) de cada NF B2C.
    n_b2c = sum(1 for ch in channels.values() if ch == "b2c")
    faixas = (parse_faixas(params.get("faixas_pedidos"))
              if params.get("usar_faixas_pedidos") else [])
    faixa_ativa = bool(faixas)
    if faixa_ativa:
        preco_b2c, qtd_cobrada_b2c, faixa_sel = faixa_para_contagem(n_b2c, faixas)
    else:
        preco_b2c, qtd_cobrada_b2c, faixa_sel = preco_unit, n_b2c, None

    # cota B: só NFs B2C, caixa normalizada não-nula e fora do grupo A,
    # na ordem imported_at, id (a lista já vem ordenada assim).
    # 02/12/2026: a cota conta CADA caixa da NF (não a NF). `cota_free[o.id]` =
    # quantas das caixas cobráveis daquela NF ficaram dentro da cota.
    cota_free: dict[int, int] = {}
    used = 0
    for o in orders:
        if channels[o.id] != "b2c":
            continue
        for k in order_boxes.box_keys(o):
            nb = normaliza_box(k)
            if nb is None or nb in grupo_a:
                continue
            if used < cota:
                cota_free[o.id] = cota_free.get(o.id, 0) + 1
                used += 1

    b2c_lines, b2b_lines = [], []
    soma_b2c = soma_b2b = 0.0

    for o in orders:
        ov = overrides.get(o.id) or {}
        keys = order_boxes.box_keys(o)
        nb = normaliza_box(keys[0]) if keys else None      # 1ª caixa (compatível)
        box_text = ", ".join(keys) if keys else o.box_used
        if channels[o.id] == "b2c":
            sem_caixa = not keys or all(normaliza_box(k) is None for k in keys)
            adic = 0.0
            free_left = cota_free.get(o.id, 0)
            for k in keys:                                  # cada caixa paga a sua
                nk = normaliza_box(k)
                if nk is None or nk in grupo_a:
                    continue
                if free_left > 0:
                    free_left -= 1
                    continue
                adic += float(box_prices.get(nk) or 0.0)
            manual_adic = float(ov.get("b2b_adicional") or 0.0)   # adicional manual da NF (genérico)
            total = preco_b2c + adic + manual_adic
            soma_b2c += total
            b2c_lines.append({
                "order_id": o.id,
                "nf_number": o.nf_number,
                "order_date": o.order_date.isoformat() if o.order_date else None,
                "imported_at": o.imported_at.isoformat() if o.imported_at else None,
                "box": box_text,
                "boxes": keys,
                "box_norm": nb,
                "itens": order_qty(o),
                "adic_caixa": r2(adic),
                "adic_manual": r2(manual_adic),
                "b2b_adicional": r2(manual_adic),
                "manuseio": r2(preco_b2c),
                "total": r2(total),
                "sem_caixa": sem_caixa,
                "note": ov.get("note") or "",
                "auto_channel": classify(o, params, None),
                "items": order_items_brief(o),
            })
        else:
            b2b_adic = float(ov.get("b2b_adicional") or 0.0)
            adic_produto = apb2b * max(0, order_qty(o) - fpb2b)   # só a partir do (franquia+1)º produto
            total = mb2b + cb2b + adic_produto + b2b_adic
            soma_b2b += total
            b2b_lines.append({
                "order_id": o.id,
                "nf_number": o.nf_number,
                "order_date": o.order_date.isoformat() if o.order_date else None,
                "imported_at": o.imported_at.isoformat() if o.imported_at else None,
                "box": box_text,
                "boxes": keys,
                "itens": order_qty(o),
                "valor_caixa_b2b": r2(cb2b),
                "manuseio_b2b": r2(mb2b),
                "adic_produto": r2(adic_produto),
                "b2b_adicional": r2(b2b_adic),
                "total": r2(total),
                "note": ov.get("note") or "",
                "auto_channel": classify(o, params, None),
                "items": order_items_brief(o),
            })

    receipts = list_month_receipts(db, seller_id, ref_month)
    aplica_skus = skus_apply(ref_month)
    skus = (skus_charge(params, count_billable_skus(db, [seller_id]).get(seller_id, 0))
            if aplica_skus else no_skus_charge())
    fatura = _fatura(
        params, soma_b2c, soma_b2b, cubagem_m3, valor_segurado, adjustments,
        n_b2c=n_b2c, preco_b2c=preco_b2c, qtd_cobrada_b2c=qtd_cobrada_b2c,
        faixa_ativa=faixa_ativa, faixa_sel=faixa_sel,
        recebimentos=receipts_charge(params, len(receipts)),
        skus=skus,
    )
    return {
        "status": "open",
        "skus_aplica": aplica_skus,
        "recebimentos_list": receipts,
        "b2c_lines": b2c_lines,
        "b2b_lines": b2b_lines,
        "soma_b2c": r2(soma_b2c),
        "soma_b2b": r2(soma_b2b),
        "n_b2c": len(b2c_lines),
        "n_b2b": len(b2b_lines),
        "cota_aplicada": len(cota_free),
        "fatura": fatura,
    }


def _faixa_aplicada_dict(faixa_sel, preco_b2c, n_b2c, qtd_cobrada_b2c):
    if not faixa_sel:
        return None
    return {
        "de": faixa_sel["de"], "ate": faixa_sel["ate"],
        "preco": r2(preco_b2c), "n_b2c": n_b2c, "qtd_cobrada": qtd_cobrada_b2c,
    }


def _fatura(params, soma_b2c, soma_b2b, cubagem, valor_segurado, adjustments,
            n_b2c=0, preco_b2c=0.0, qtd_cobrada_b2c=None,
            faixa_ativa=False, faixa_sel=None, recebimentos=None, skus=None) -> dict:
    receb = recebimentos or {"qtd": 0, "franquia": 0, "valor_unit": 0.0, "adicional": 0.0}
    sk = skus or no_skus_charge()
    preco_unit = float(params.get("preco_unitario") or 0.0)
    min_ped = int(params.get("min_pedidos") or 0)
    # Mínimo do plano (01/10/2026), vale com ou sem faixa: até `min_ped` NFs B2C a
    # seller paga o valor mínimo (os pedidos NÃO são multiplicados por preço
    # nenhum) + os adicionais por NF. Passou do mínimo, cobra como sempre.
    valor_min = float(params.get("valor_minimo_b2c") or 0.0)
    usa_minimo = valor_min > 0 and n_b2c <= min_ped
    if usa_minimo:
        adics_b2c = soma_b2c - n_b2c * preco_b2c
        floor = valor_min
        b2c_min = valor_min + adics_b2c
        min_atingiu_piso = False
    elif faixa_ativa:
        # A faixa já embute o piso via `qtd_cobrada` (>= n_b2c só quando abaixo
        # da 1ª faixa). Os adicionais de caixa/manual continuam por cima.
        adics_b2c = soma_b2c - n_b2c * preco_b2c
        floor = (qtd_cobrada_b2c or 0) * preco_b2c
        b2c_min = floor + adics_b2c
        min_atingiu_piso = (qtd_cobrada_b2c or 0) > n_b2c
    else:
        floor = min_ped * preco_unit
        b2c_min = max(soma_b2c, floor)
        min_atingiu_piso = floor > soma_b2c + 0.001
    b2b_min = soma_b2b
    # `seguro_incluso` = "cobrar seguro?": ligado cobra, desligado não cobra.
    # (O nome da coluna foi mantido por compatibilidade; o rótulo na tela é "Cobrar seguro?".)
    seguro = (
        float(valor_segurado or 0.0) * float(params.get("aliquota_seguro") or 0.0) / 100.0
        if params.get("seguro_incluso") else 0.0
    )
    exc_m3 = max(0.0, float(cubagem or 0.0) - float(params.get("franquia_m3") or 0.0))
    armazenagem = exc_m3 * float(params.get("preco_m3") or 0.0)
    avulsos = sum(int(a.get("sign") or 1) * float(a.get("valor") or 0.0) for a in adjustments)
    subtotal_b2c = b2c_min + seguro + armazenagem + avulsos
    subtotal_b2b = b2b_min
    return {
        "b2c_min": r2(b2c_min),
        "b2b_min": r2(b2b_min),
        "seguro": r2(seguro),
        "armazenagem": r2(armazenagem),
        "avulsos": r2(avulsos),
        "subtotal_b2c": r2(subtotal_b2c),
        "subtotal_b2b": r2(subtotal_b2b),
        # Recebimentos de carga: linha PROPRIA no total (nao entra nos subtotais B2C/B2B).
        "recebimentos": receb,
        # SKUs com saldo: outra linha própria, também fora dos subtotais.
        "skus": sk,
        "total_geral": r2(subtotal_b2c + subtotal_b2b + receb["adicional"] + sk["adicional"]),
        "floor_b2c": r2(floor),
        "soma_real_b2c": r2(soma_b2c),
        "min_atingiu_piso": min_atingiu_piso,
        "faixa_aplicada": None if usa_minimo else _faixa_aplicada_dict(
            faixa_sel, preco_b2c, n_b2c, qtd_cobrada_b2c),
        "minimo_aplicado": ({"pedidos": min_ped, "valor": r2(valor_min), "n_b2c": n_b2c}
                            if usa_minimo else None),
        "exc_m3": round(exc_m3, 4),
    }


# ── snapshot (fechar / reabrir) ──────────────────────────────────────────────

def freeze(db: Session, closing: models.BillingMonthlyClosing, computed: dict) -> None:
    """Grava BillingClosingLine + cache dos totais. Chamado no `close`."""
    db.query(models.BillingClosingLine).filter(
        models.BillingClosingLine.closing_id == closing.id
    ).delete(synchronize_session=False)

    for ln in computed["b2c_lines"]:
        db.add(models.BillingClosingLine(
            closing_id=closing.id, nf_number=ln["nf_number"],
            order_date=_parse_date(ln["order_date"]),
            imported_at=_parse_dt(ln["imported_at"]),
            channel="b2c", box=ln["box"], itens=ln.get("itens"),
            adic_caixa=ln["adic_caixa"],
            # adicional manual da NF dobrado no bucket manuseio (igual o B2B faz
            # com valor_caixa_b2b); o total já inclui tudo.
            manuseio=r2(ln["manuseio"] + ln.get("adic_manual", 0.0)),
            adic_manual=r2(ln.get("adic_manual", 0.0)),
            total=ln["total"], sem_caixa=ln["sem_caixa"],
        ))
    for ln in computed["b2b_lines"]:
        db.add(models.BillingClosingLine(
            closing_id=closing.id, nf_number=ln["nf_number"],
            order_date=_parse_date(ln["order_date"]),
            imported_at=_parse_dt(ln["imported_at"]),
            channel="b2b", box=ln["box"], itens=ln.get("itens"),
            adic_caixa=ln["b2b_adicional"],
            manuseio=r2(ln["manuseio_b2b"] + ln["valor_caixa_b2b"] + ln["adic_produto"]),
            valor_caixa_b2b=r2(ln["valor_caixa_b2b"]),
            adic_produto=r2(ln["adic_produto"]),
            total=ln["total"], sem_caixa=False,
        ))

    f = computed["fatura"]
    closing.t_b2c_min = f["b2c_min"]
    closing.t_b2b_min = f["b2b_min"]
    closing.t_seguro = f["seguro"]
    closing.t_armazenagem = f["armazenagem"]
    closing.t_avulsos = f["avulsos"]
    closing.t_subtotal_b2c = f["subtotal_b2c"]
    closing.t_subtotal_b2b = f["subtotal_b2b"]
    closing.t_total_geral = f["total_geral"]
    # Recebimentos de carga: congela contagem, adicional e a lista (a tela da aba
    # le daqui em mes fechado, nao recalcula).
    rc = f.get("recebimentos") or {}
    closing.n_recebimentos = int(rc.get("qtd") or 0)
    closing.t_recebimentos = float(rc.get("adicional") or 0.0)
    closing.recebimentos_json = json.dumps(computed.get("recebimentos_list") or [], ensure_ascii=False)
    # SKUs com saldo: nulo quando o mês não tem a cobrança.
    sk = f.get("skus") or {}
    aplica = bool(computed.get("skus_aplica"))
    closing.n_skus = int(sk.get("qtd") or 0) if aplica else None
    closing.t_skus = float(sk.get("adicional") or 0.0) if aplica else None


def clear_snapshot(db: Session, closing: models.BillingMonthlyClosing) -> None:
    db.query(models.BillingClosingLine).filter(
        models.BillingClosingLine.closing_id == closing.id
    ).delete(synchronize_session=False)
    for c in ("t_b2c_min", "t_b2b_min", "t_seguro", "t_armazenagem", "t_avulsos",
              "t_subtotal_b2c", "t_subtotal_b2b", "t_total_geral",
              "n_recebimentos", "t_recebimentos", "recebimentos_json",
              "n_skus", "t_skus"):
        setattr(closing, c, None)


def read_frozen(db: Session, closing: models.BillingMonthlyClosing) -> dict:
    """Reconstrói a estrutura de `compute_live` a partir do snapshot congelado."""
    lines = db.query(models.BillingClosingLine).filter(
        models.BillingClosingLine.closing_id == closing.id
    ).order_by(models.BillingClosingLine.imported_at.asc(),
               models.BillingClosingLine.id.asc()).all()

    # Fechamentos anteriores a 01/10/2026 não têm os componentes gravados à parte
    # (colunas NULL): derivam-se dos parâmetros congelados no próprio fechamento.
    # O `total` da NF nunca é recalculado, só lido.
    _n_b2c_lines = sum(1 for x in lines if x.channel == "b2c")
    if getattr(closing, "usar_faixas_pedidos", False):
        _fx0 = parse_faixas(getattr(closing, "faixas_pedidos", ""))
        _preco_b2c_fz = faixa_para_contagem(_n_b2c_lines, _fx0)[0] or 0.0
    else:
        _preco_b2c_fz = float(closing.preco_unitario or 0.0)
    _cb2b_fz = float(closing.valor_caixa_b2b or 0.0)
    _mb2b_fz = float(closing.manuseio_b2b or 0.0)

    b2c_lines, b2b_lines = [], []
    for ln in lines:
        d = {
            "order_id": None,
            "nf_number": ln.nf_number,
            "order_date": ln.order_date.isoformat() if ln.order_date else None,
            "imported_at": ln.imported_at.isoformat() if ln.imported_at else None,
            "box": ln.box,
            "boxes": [x.strip() for x in ln.box.split(",") if x.strip()] if ln.box else [],
            "total": r2(ln.total),
            "note": "",
        }
        if ln.channel == "b2c":
            if ln.adic_manual is not None:
                _man = float(ln.adic_manual)
            else:
                _man = max(0.0, float(ln.manuseio or 0.0) - _preco_b2c_fz)
            d.update({"adic_caixa": r2(ln.adic_caixa), "adic_manual": r2(_man),
                      "b2b_adicional": r2(_man),
                      "manuseio": r2(float(ln.manuseio or 0.0) - _man),
                      "sem_caixa": ln.sem_caixa, "box_norm": normaliza_box(ln.box.split(",")[0].strip() if ln.box else ln.box),
                      "itens": ln.itens, "auto_channel": "b2c"})
            b2c_lines.append(d)
        else:
            if ln.valor_caixa_b2b is not None:
                _cx = float(ln.valor_caixa_b2b)
                _ap = float(ln.adic_produto or 0.0)
            else:
                _cx = _cb2b_fz
                _ap = max(0.0, float(ln.manuseio or 0.0) - _mb2b_fz - _cx)
            d.update({"b2b_adicional": r2(ln.adic_caixa),
                      "manuseio_b2b": r2(float(ln.manuseio or 0.0) - _cx - _ap),
                      "valor_caixa_b2b": r2(_cx), "adic_produto": r2(_ap),
                      "itens": ln.itens, "auto_channel": "b2b"})
            b2b_lines.append(d)

    _n_b2c = len(b2c_lines)
    _soma_b2c = sum(l["total"] for l in b2c_lines)
    _val_min = float(getattr(closing, "valor_minimo_b2c", 0.0) or 0.0)
    _usa_min = _val_min > 0 and _n_b2c <= int(closing.min_pedidos or 0)
    if _usa_min:
        _floor, _min_piso, _faixa_ap = _val_min, False, None
    elif getattr(closing, "usar_faixas_pedidos", False):
        _fx = parse_faixas(getattr(closing, "faixas_pedidos", ""))
        _preco_b2c, _qtd_cobrada, _faixa_sel = faixa_para_contagem(_n_b2c, _fx)
        _floor = (_qtd_cobrada or 0) * (_preco_b2c or 0.0)
        _min_piso = (_qtd_cobrada or 0) > _n_b2c
        _faixa_ap = _faixa_aplicada_dict(_faixa_sel, _preco_b2c or 0.0, _n_b2c, _qtd_cobrada)
    else:
        _floor = (closing.min_pedidos or 0) * (closing.preco_unitario or 0.0)
        _min_piso = r2(closing.t_b2c_min) > r2(_soma_b2c) + 0.001
        _faixa_ap = None

    # Nulo = fechado sem a cobrança por SKU (antes da regra ou antes de 11/2026).
    _aplica_skus = getattr(closing, "n_skus", None) is not None
    _skus = ({
        "qtd": int(closing.n_skus),
        "franquia": int(closing.franquia_skus or 0),
        "valor_unit": r2(closing.valor_sku_adicional),
        "adicional": r2(closing.t_skus),
    } if _aplica_skus else no_skus_charge())

    fatura = {
        "b2c_min": r2(closing.t_b2c_min), "b2b_min": r2(closing.t_b2b_min),
        "seguro": r2(closing.t_seguro), "armazenagem": r2(closing.t_armazenagem),
        "avulsos": r2(closing.t_avulsos), "subtotal_b2c": r2(closing.t_subtotal_b2c),
        "subtotal_b2b": r2(closing.t_subtotal_b2b), "total_geral": r2(closing.t_total_geral),
        # Mes fechado antes de 23/10/2026: colunas nulas = sem recebimentos cobrados.
        "recebimentos": {
            "qtd": int(getattr(closing, "n_recebimentos", None) or 0),
            "franquia": int(getattr(closing, "franquia_recebimentos", 0) or 0),
            "valor_unit": r2(getattr(closing, "valor_recebimento", 0.0) or 0.0),
            "adicional": r2(getattr(closing, "t_recebimentos", None) or 0.0),
        },
        "skus": _skus,
        "floor_b2c": r2(_floor),
        "soma_real_b2c": r2(_soma_b2c),
        "min_atingiu_piso": _min_piso,
        "faixa_aplicada": _faixa_ap,
        "minimo_aplicado": ({"pedidos": int(closing.min_pedidos or 0), "valor": r2(_val_min),
                             "n_b2c": _n_b2c} if _usa_min else None),
        "exc_m3": round(max(0.0, (closing.cubagem_m3 or 0.0) - (closing.franquia_m3 or 0.0)), 4),
    }
    try:
        _rec_list = json.loads(getattr(closing, "recebimentos_json", None) or "[]")
    except ValueError:
        _rec_list = []
    return {
        "status": "closed",
        "skus_aplica": _aplica_skus,
        "recebimentos_list": _rec_list,
        "b2c_lines": b2c_lines, "b2b_lines": b2b_lines,
        "soma_b2c": r2(sum(l["total"] for l in b2c_lines)),
        "soma_b2b": r2(sum(l["total"] for l in b2b_lines)),
        "n_b2c": len(b2c_lines), "n_b2b": len(b2b_lines),
        "cota_aplicada": None,
        "fatura": fatura,
    }


def _parse_date(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(s).date()
    except ValueError:
        return None


def _parse_dt(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(s)
    except ValueError:
        return None
