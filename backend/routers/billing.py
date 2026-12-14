"""
WMS Kiwkiw - Router de Faturamento (reescrito em 31/08/2026)
============================================================
Fechamento mensal por (seller x mês). Toda a matemática está em
`backend/services/billing_calc.py`; os documentos em
`backend/services/billing_docs.py`.

`billing_configs` e as colunas comerciais de `Seller` NÃO são mais lidas
nem escritas por este módulo (ficam para rollback).

Permissão: tudo `require_admin`, EXCETO:
  * os dois endpoints de `seller-params` e os de `seller-box-prices`, usados
    pela aba "Comercial" do cadastro de Sellers (`require_manager_or_above`);
  * o bloco `/billing/my/...` (02/09/2026), usado pela aba "Financeiro" do
    Portal do Seller: `require_authenticated` + `current_user.seller_id`
    obrigatório. O seller NUNCA informa um `seller_id` — ele vem do token —
    e o payload devolvido é podado das tarifas do contrato.

⚠️ Acesso Protegido ao Financeiro (02/09/2026) — TEMPORARIAMENTE DESATIVADO
em 04/09/2026, a pedido do dono: o envio de e-mail (Resend) ainda estava
sendo configurado e a equipe precisava usar o Faturamento na hora. A
infraestrutura inteira continua no código (`require_billing_access` em
backend/auth.py, `backend/routers/billing_access.py`, `BillingAccessCode`
em models.py, `billing_access_mail.py`, o portão em Billing.tsx) — só a
dependency dos 11 endpoints com R$ voltou de `require_billing_access` pra
`require_admin`. Pra reativar: trocar `Depends(require_admin)` de volta pra
`Depends(require_billing_access)` nesses 11 endpoints (ver git log do commit
que fez essa troca pra achar as linhas exatas) e reativar `ACCESS_GATE_ENABLED`
em Billing.tsx.
"""

import io
import json
import re
import uuid
import zipfile
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from ..database import get_db
from ..auth import require_manager_or_above, require_admin, require_billing_access, require_authenticated
from .. import models, schemas
from ..models import FileType, OrderStatus
from ..timezone_utils import now_brasilia
from ..services import billing_calc as calc
from ..services import billing_docs as docs
from ..services import seller_boxes

router = APIRouter(prefix="/billing", tags=["Faturamento"])

_MONTH_RE = re.compile(r"^\d{4}-\d{2}$")

# Unificação de 01/09/2026: TODO parâmetro de cobrança vive só em
# `billing_seller_params`. A aba Comercial de Sellers e o Faturamento de mês
# ABERTO leem/gravam o mesmo registro; mês FECHADO usa o snapshot congelado em
# `billing_monthly_closings`. Não há mais parâmetro "só do mês".


def _check_month(ref_month: str):
    if not _MONTH_RE.match(ref_month):
        raise HTTPException(400, "ref_month deve ser 'YYYY-MM'")


def _audit(db: Session, user, action: str, entity_id: Optional[int], detail: dict):
    db.add(models.AuditLog(
        entity_type="Billing", entity_id=entity_id, action=action,
        detail=json.dumps(detail, ensure_ascii=False, default=str),
        user_id=user.id, timestamp=now_brasilia(),
    ))


def _normalize_faixas(raw: str, usar: bool) -> str:
    """Valida o JSON de faixas de pedidos B2C e devolve a forma canônica.

    Regras: `de`/`ate` inteiros >= 1, `de` <= `ate`, `preco` >= 0, faixas
    contíguas (a `ate` de uma = `de` da próxima menos 1). Toggle ligado exige
    ao menos uma faixa. 400 em qualquer violação.
    """
    raw = (raw or "").strip()
    faixas: list[dict] = []
    if raw:
        try:
            data = json.loads(raw)
        except ValueError:
            raise HTTPException(400, "Faixas de pedidos: JSON inválido.")
        if not isinstance(data, list):
            raise HTTPException(400, "Faixas de pedidos: esperado uma lista.")
        for i, it in enumerate(data, 1):
            try:
                de = int(it["de"])
                ate = int(it["ate"])
                preco = round(float(it["preco"]) + 1e-9, 2)
            except (KeyError, TypeError, ValueError):
                raise HTTPException(400, f"Faixas de pedidos: faixa {i} inválida (de / até / preço).")
            if de < 1 or ate < de or preco < 0:
                raise HTTPException(400, f"Faixas de pedidos: faixa {i} com valores fora de faixa.")
            faixas.append({"de": de, "ate": ate, "preco": preco})
        faixas.sort(key=lambda f: f["de"])
        for a, b in zip(faixas, faixas[1:]):
            if b["de"] != a["ate"] + 1:
                raise HTTPException(
                    400,
                    "Faixas de pedidos: têm que ser contíguas — a 'até' de uma "
                    "faixa deve ser o 'de' da próxima menos 1.",
                )
    if usar and not faixas:
        raise HTTPException(400, "Cobrança por faixa de pedidos ligada, mas nenhuma faixa definida.")
    return json.dumps(faixas, ensure_ascii=False)


def _normalize_inicio_contrato(raw: str) -> str:
    """Vazio, ou 'YYYY-MM' com mês 01–12. Qualquer outra coisa → 400."""
    v = (raw or "").strip()
    if v and not re.match(r"^\d{4}-(0[1-9]|1[0-2])$", v):
        raise HTTPException(400, "Mês de início do contrato deve ser 'AAAA-MM'.")
    return v


def _apply_params(row: models.BillingSellerParams, body: schemas.BillingSellerParamsIn):
    """Grava os parâmetros recebidos. Campo opcional ausente (tela aberta antes
    de uma publicação) mantém o valor gravado."""
    for f in calc.PARAM_FIELDS:
        value = getattr(body, f)
        if value is not None:
            setattr(row, f, value)


def _seller_or_404(db: Session, seller_id: int) -> models.Seller:
    s = db.query(models.Seller).filter(models.Seller.id == seller_id).first()
    if not s:
        raise HTTPException(404, f"Seller {seller_id} não encontrado")
    return s


# ── seller-params ────────────────────────────────────────────────────────────

def _get_or_create_params(db: Session, seller_id: int) -> models.BillingSellerParams:
    row = db.query(models.BillingSellerParams).filter(
        models.BillingSellerParams.seller_id == seller_id
    ).first()
    if row is None:
        row = models.BillingSellerParams(seller_id=seller_id, **calc.DEFAULT_PARAMS)
        db.add(row)
        db.commit()
        db.refresh(row)
    return row


@router.get("/seller-params/{seller_id}", response_model=schemas.BillingSellerParamsOut)
def get_seller_params(
    seller_id: int,
    current_user: models.User = Depends(require_manager_or_above),
    db: Session = Depends(get_db),
):
    _seller_or_404(db, seller_id)
    return _get_or_create_params(db, seller_id)


@router.put("/seller-params/{seller_id}", response_model=schemas.BillingSellerParamsOut)
def put_seller_params(
    seller_id: int,
    body: schemas.BillingSellerParamsIn,
    current_user: models.User = Depends(require_manager_or_above),
    db: Session = Depends(get_db),
):
    _seller_or_404(db, seller_id)
    row = _get_or_create_params(db, seller_id)
    faixas_norm = _normalize_faixas(body.faixas_pedidos, body.usar_faixas_pedidos)
    inicio_norm = _normalize_inicio_contrato(body.inicio_contrato)
    # Fonte única: grava TODOS os parâmetros no default do seller. É o mesmo
    # registro que o Faturamento de mês aberto lê e grava.
    _apply_params(row, body)
    row.faixas_pedidos = faixas_norm   # forma canônica (validada acima)
    row.inicio_contrato = inicio_norm  # metadado, fora de PARAM_FIELDS
    _audit(db, current_user, "UPDATE_SELLER_PARAMS", seller_id, body.model_dump())
    db.commit()
    db.refresh(row)
    return row


# ── tabela global de caixas ──────────────────────────────────────────────────

@router.get("/box-prices")
def get_box_prices(
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    by_key = {r.box_key: r.price for r in db.query(models.BillingBoxPrice).all()}
    ordered = list(calc.CANONICAL_BOXES) + [k for k in by_key if k not in calc.CANONICAL_BOXES]
    return {"prices": [{"box_key": k, "price": by_key.get(k)} for k in ordered]}


@router.put("/box-prices")
def put_box_prices(
    body: schemas.BillingBoxPricesIn,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    by_key = {r.box_key: r for r in db.query(models.BillingBoxPrice).all()}
    for item in body.prices:
        r = by_key.get(item.box_key)
        if r is None:
            r = models.BillingBoxPrice(box_key=item.box_key)
            db.add(r)
        r.price = item.price
    _audit(db, current_user, "UPDATE_BOX_PRICES", None,
           {"prices": [i.model_dump() for i in body.prices]})
    db.commit()
    return get_box_prices(current_user, db)


# ── preço de caixa por seller (aba "Caixas" do cadastro) ─────────────────────

def _seller_box_prices_dict(db: Session, seller_id: int) -> dict:
    return {
        r.box_key: r.price
        for r in db.query(models.BillingSellerBoxPrice)
        .filter(models.BillingSellerBoxPrice.seller_id == seller_id).all()
        if r.price is not None
    }


def _effective_box_prices(db: Session, seller_id: int) -> dict:
    """Global sobrescrito pelo preço do seller onde houver."""
    eff = _box_prices_dict(db)
    eff.update(_seller_box_prices_dict(db, seller_id))
    return eff


@router.get("/seller-box-prices/{seller_id}")
def get_seller_box_prices(
    seller_id: int,
    current_user: models.User = Depends(require_manager_or_above),
    db: Session = Depends(get_db),
):
    _seller_or_404(db, seller_id)
    by_key = {
        r.box_key: r.price
        for r in db.query(models.BillingSellerBoxPrice)
        .filter(models.BillingSellerBoxPrice.seller_id == seller_id).all()
    }
    return {"prices": [{"box_key": k, "price": by_key.get(k)}
                       for k in calc.CANONICAL_BOXES]}


@router.put("/seller-box-prices/{seller_id}")
def put_seller_box_prices(
    seller_id: int,
    body: schemas.BillingSellerBoxPricesIn,
    current_user: models.User = Depends(require_manager_or_above),
    db: Session = Depends(get_db),
):
    _seller_or_404(db, seller_id)
    rows = {
        r.box_key: r
        for r in db.query(models.BillingSellerBoxPrice)
        .filter(models.BillingSellerBoxPrice.seller_id == seller_id).all()
    }
    for item in body.prices:
        r = rows.get(item.box_key)
        if item.price is None:
            if r is not None:
                db.delete(r)          # sem valor = volta a usar o global
        elif r is None:
            db.add(models.BillingSellerBoxPrice(
                seller_id=seller_id, box_key=item.box_key, price=item.price))
        else:
            r.price = item.price
    _audit(db, current_user, "UPDATE_SELLER_BOX_PRICES", seller_id,
           {"prices": [i.model_dump() for i in body.prices]})
    db.commit()
    return get_seller_box_prices(seller_id, current_user, db)


# ── fechamento ───────────────────────────────────────────────────────────────

def _box_prices_dict(db: Session) -> dict:
    return {r.box_key: r.price for r in db.query(models.BillingBoxPrice).all()}


def _overrides_dict(closing: Optional[models.BillingMonthlyClosing]) -> dict:
    if not closing:
        return {}
    return {
        o.order_id: {
            "channel_override": o.channel_override,
            "b2b_adicional": o.b2b_adicional,
            "note": o.note,
        }
        for o in closing.nf_overrides
    }


def _adjustments_list(closing: Optional[models.BillingMonthlyClosing]) -> list:
    if not closing:
        return []
    return [
        {"descricao": a.descricao, "obs": a.obs, "sign": a.sign, "valor": a.valor,
         "repetir": bool(a.repetir), "repeat_key": a.repeat_key}
        for a in closing.adjustments
    ]


def _build_payload(db: Session, seller: models.Seller, ref_month: str) -> dict:
    closing = (
        db.query(models.BillingMonthlyClosing)
        .options(
            joinedload(models.BillingMonthlyClosing.nf_overrides),
            joinedload(models.BillingMonthlyClosing.adjustments),
        )
        .filter(
            models.BillingMonthlyClosing.seller_id == seller.id,
            models.BillingMonthlyClosing.ref_month == ref_month,
        )
        .first()
    )
    box_prices = _effective_box_prices(db, seller.id)

    # Metadado do aviso de reajuste — vive só em billing_seller_params, nunca no
    # snapshot; o alerta é sempre calculado ao vivo contra o ref_month exibido.
    sp_row = db.query(models.BillingSellerParams).filter(
        models.BillingSellerParams.seller_id == seller.id).first()
    inicio_contrato = (getattr(sp_row, "inicio_contrato", "") or "") if sp_row else ""

    if closing and closing.status == "closed":
        params = calc.params_from_obj(closing)
        cubagem = closing.cubagem_m3 or 0.0
        valor_segurado = closing.valor_segurado or 0.0
        adjustments = _adjustments_list(closing)
        computed = calc.read_frozen(db, closing)
    else:
        # Mês aberto: os parâmetros vêm SEMPRE do default do seller (fonte
        # única). As colunas de parâmetro do `closing`, se a linha existir, só
        # voltam a valer quando o mês é fechado (snapshot congelado).
        params = calc.default_params_for_seller(db, seller.id)
        cubagem = params["cubagem_m3"]
        valor_segurado = params["valor_segurado"]
        adjustments = _adjustments_list(closing)
        computed = calc.compute_live(
            db, seller.id, ref_month, params, cubagem, valor_segurado,
            _overrides_dict(closing), adjustments, box_prices,
        )

    return {
        "seller_id": seller.id,
        "seller_name": seller.trade_name or seller.name,
        "seller_active": seller.active,
        "ref_month": ref_month,
        "status": "closed" if (closing and closing.status == "closed") else "open",
        "persisted": closing is not None,
        "closed_at": closing.closed_at.isoformat() if (closing and closing.closed_at) else None,
        "closed_by_id": closing.closed_by_id if closing else None,
        "params": params,
        "cubagem_m3": cubagem,
        "valor_segurado": valor_segurado,
        "adjustments": adjustments,
        "box_prices": [{"box_key": k, "price": v} for k, v in box_prices.items()],
        # Apelidos das caixas próprias (14/12/2026). As linhas seguem com a CHAVE:
        # o seletor de caixa da tela interna grava a partir dela.
        "box_labels": seller_boxes.labels_of(seller_boxes.own_boxes(db, seller.id)),
        "grupo_a": sorted(calc.parse_grupo_a(params.get("tipos_caixa_inclusos") or "")),
        "inicio_contrato": inicio_contrato,
        "reajuste_alerta": calc.reajuste_alerta(inicio_contrato, ref_month),
        **computed,
    }


def _propagate_adjustments(db: Session, seller_id: int, ref_month: str) -> Optional[str]:
    """Copia as linhas avulsas marcadas com "Repetir" para o mês seguinte do seller.

    - Mês seguinte FECHADO: não copia (devolve um aviso para a tela).
    - Mês seguinte sem fechamento salvo: cria um 'open' só com as cópias.
    - Dedupe por `repeat_key`: se o mês seguinte já tem a linha (mesmo editada), não
      duplica nem sobrescreve. A cópia nasce com `repetir=True` (a cadeia continua).
    """
    src = db.query(models.BillingMonthlyClosing).options(
        joinedload(models.BillingMonthlyClosing.adjustments)
    ).filter(
        models.BillingMonthlyClosing.seller_id == seller_id,
        models.BillingMonthlyClosing.ref_month == ref_month,
    ).first()
    if src is None:
        return None
    lines = [a for a in src.adjustments if a.repetir and a.repeat_key]
    if not lines:
        return None
    nxt = calc.next_ref_month(ref_month)
    dst = db.query(models.BillingMonthlyClosing).options(
        joinedload(models.BillingMonthlyClosing.adjustments)
    ).filter(
        models.BillingMonthlyClosing.seller_id == seller_id,
        models.BillingMonthlyClosing.ref_month == nxt,
    ).first()
    if dst is not None and dst.status == "closed":
        return (f"O mês seguinte ({nxt[5:7]}/{nxt[:4]}) já está fechado: as linhas "
                f"marcadas para repetir não foram copiadas.")
    if dst is None:
        dst = models.BillingMonthlyClosing(seller_id=seller_id, ref_month=nxt, status="open")
        db.add(dst)
        db.flush()
        existing = set()
    else:
        existing = {a.repeat_key for a in dst.adjustments if a.repeat_key}
    for a in lines:
        if a.repeat_key in existing:
            continue
        db.add(models.BillingClosingAdjustment(
            closing_id=dst.id, descricao=a.descricao, obs=a.obs, sign=a.sign,
            valor=a.valor, repetir=True, repeat_key=a.repeat_key,
        ))
    db.commit()
    return None


@router.get("/closing/{seller_id}/{ref_month}")
def get_closing(
    seller_id: int, ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _seller_or_404(db, seller_id)
    return _build_payload(db, seller, ref_month)


@router.put("/closing/{seller_id}/{ref_month}")
def put_closing(
    seller_id: int, ref_month: str,
    body: schemas.BillingClosingDraftIn,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _seller_or_404(db, seller_id)

    closing = db.query(models.BillingMonthlyClosing).filter(
        models.BillingMonthlyClosing.seller_id == seller_id,
        models.BillingMonthlyClosing.ref_month == ref_month,
    ).first()
    if closing and closing.status == "closed":
        raise HTTPException(409, "Mês fechado. Reabra para editar.")
    if closing is None:
        closing = models.BillingMonthlyClosing(seller_id=seller_id, ref_month=ref_month,
                                               status="open")
        db.add(closing)
        db.flush()

    faixas_norm = _normalize_faixas(body.faixas_pedidos, body.usar_faixas_pedidos)
    inicio_norm = _normalize_inicio_contrato(body.inicio_contrato)
    # Fonte única: os parâmetros do rascunho vão para o default do seller
    # (billing_seller_params) — o mesmo registro da aba Comercial. A linha do
    # `closing` guarda só o que é do mês: ajustes avulsos e overrides de NF.
    sp = _get_or_create_params(db, seller_id)
    _apply_params(sp, body)
    sp.faixas_pedidos = faixas_norm
    sp.inicio_contrato = inicio_norm

    db.query(models.BillingClosingAdjustment).filter(
        models.BillingClosingAdjustment.closing_id == closing.id
    ).delete(synchronize_session=False)
    for a in body.adjustments:
        db.add(models.BillingClosingAdjustment(
            closing_id=closing.id, descricao=a.descricao or "", obs=a.obs or "",
            sign=1 if (a.sign or 1) >= 0 else -1, valor=a.valor or 0.0,
            repetir=bool(a.repetir),
            # a chave identifica "a mesma linha" entre meses; nasce na 1ª vez que é marcada
            repeat_key=(a.repeat_key or (str(uuid.uuid4()) if a.repetir else None)),
        ))

    db.query(models.BillingClosingNF).filter(
        models.BillingClosingNF.closing_id == closing.id
    ).delete(synchronize_session=False)
    for o in body.nf_overrides:
        ch = o.channel_override if o.channel_override in ("b2c", "b2b") else None
        if ch is None and o.b2b_adicional is None and not o.note:
            continue
        db.add(models.BillingClosingNF(
            closing_id=closing.id, order_id=o.order_id, channel_override=ch,
            b2b_adicional=o.b2b_adicional, note=o.note,
        ))

    db.commit()
    aviso = _propagate_adjustments(db, seller_id, ref_month)
    payload = _build_payload(db, seller, ref_month)
    payload["repetir_aviso"] = aviso
    return payload


# O endpoint `apply-forward` foi removido na unificação de 01/09/2026: com a
# fonte única, todo mês aberto já lê o mesmo `billing_seller_params` — não há
# nada para "aplicar aos meses seguintes".


@router.post("/closing/{seller_id}/{ref_month}/close")
def close_month(
    seller_id: int, ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _seller_or_404(db, seller_id)
    closing = db.query(models.BillingMonthlyClosing).options(
        joinedload(models.BillingMonthlyClosing.nf_overrides),
        joinedload(models.BillingMonthlyClosing.adjustments),
    ).filter(
        models.BillingMonthlyClosing.seller_id == seller_id,
        models.BillingMonthlyClosing.ref_month == ref_month,
    ).first()
    if closing is None:
        closing = models.BillingMonthlyClosing(seller_id=seller_id, ref_month=ref_month,
                                               status="open")
        db.add(closing)
        db.flush()
    if closing.status == "closed":
        raise HTTPException(409, "Mês já está fechado.")

    # Snapshot: congela os parâmetros ATUAIS do seller (fonte única) na linha do
    # fechamento. A partir daqui a fatura desse mês não muda mais se o seller for
    # editado; reabrir apaga o snapshot e volta a seguir o default do seller.
    sp = _get_or_create_params(db, seller_id)
    for f in calc.PARAM_FIELDS:
        setattr(closing, f, getattr(sp, f))

    params = calc.params_from_obj(closing)
    computed = calc.compute_live(
        db, seller_id, ref_month, params,
        closing.cubagem_m3 or 0.0, closing.valor_segurado or 0.0,
        _overrides_dict(closing), _adjustments_list(closing),
        _effective_box_prices(db, seller_id),
    )
    calc.freeze(db, closing, computed)
    closing.status = "closed"
    closing.closed_at = now_brasilia()
    closing.closed_by_id = current_user.id
    _audit(db, current_user, "CLOSE_MONTH", closing.id,
           {"ref_month": ref_month, "total_geral": computed["fatura"]["total_geral"]})
    db.commit()
    aviso = _propagate_adjustments(db, seller_id, ref_month)
    payload = _build_payload(db, seller, ref_month)
    payload["repetir_aviso"] = aviso
    return payload


@router.post("/closing/{seller_id}/{ref_month}/reopen")
def reopen_month(
    seller_id: int, ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _seller_or_404(db, seller_id)
    closing = db.query(models.BillingMonthlyClosing).filter(
        models.BillingMonthlyClosing.seller_id == seller_id,
        models.BillingMonthlyClosing.ref_month == ref_month,
    ).first()
    if closing is None or closing.status != "closed":
        raise HTTPException(409, "Mês não está fechado.")
    calc.clear_snapshot(db, closing)
    closing.status = "open"
    closing.closed_at = None
    closing.closed_by_id = None
    _audit(db, current_user, "REOPEN_MONTH", closing.id, {"ref_month": ref_month})
    db.commit()
    return _build_payload(db, seller, ref_month)


# ── documentos ───────────────────────────────────────────────────────────────

def _ascii(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", s or "")


def _internal_doc_payload(payload: dict) -> dict:
    """PDF/Excel da equipe: caixa própria renomeada sai como "Própria M (Apelido)"."""
    seller_boxes.rename_payload(payload, payload.get("box_labels") or {}, both=True)
    return payload


@router.get("/closing/{seller_id}/{ref_month}/pdf")
def closing_pdf(
    seller_id: int, ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _seller_or_404(db, seller_id)
    payload = _internal_doc_payload(_build_payload(db, seller, ref_month))
    buf = io.BytesIO(docs.invoice_pdf_bytes(payload))
    fname = f"fatura_{_ascii(payload['seller_name'])}_{ref_month}.pdf"
    return StreamingResponse(buf, media_type="application/pdf",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})


@router.get("/closing/{seller_id}/{ref_month}/excel")
def closing_excel(
    seller_id: int, ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _seller_or_404(db, seller_id)
    payload = _internal_doc_payload(_build_payload(db, seller, ref_month))
    buf = io.BytesIO(docs.invoice_xlsx_bytes(payload))
    fname = f"fatura_{_ascii(payload['seller_name'])}_{ref_month}.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


# ── portal do seller (aba "Financeiro") ──────────────────────────────────────
#
# Escopo pelo TOKEN: não existe parâmetro `seller_id` nestas rotas, então não há
# como um seller pedir a fatura de outro. Na prática só o role `client` passa —
# admin/manager/operator têm `seller_id` nulo e caem no 403.

# Campos podados do payload antes de devolver ao seller: são as tarifas do
# contrato (o "como se calcula"), que ele não deve enxergar no portal.
#
# 12/11/2026: `params` (os "Parametros do mes") e os campos de piso/faixa da
# fatura deixaram de ser podados — o seller ja os recebia no PDF/Excel e agora
# tambem os ve no portal (aba Financeiro, bloco recolhivel, so leitura). Segue
# escondido: tabela global/por seller de preco de caixa, grupo A, mes de inicio
# do contrato e o aviso de reajuste.
_SELLER_HIDDEN_TOP = ("box_prices", "grupo_a", "inicio_contrato", "reajuste_alerta", "box_labels")
_SELLER_HIDDEN_FATURA: tuple = ()


def _my_seller(db: Session, current_user: models.User) -> models.Seller:
    if not current_user.seller_id:
        raise HTTPException(403, "Usuário sem seller vinculado")
    return _seller_or_404(db, current_user.seller_id)


def _mask_receipts_for_seller(payload: dict) -> None:
    """
    Recebimentos de carga (23/10/2026) para o SELLER: so aparece com o mes
    FECHADO, e so quantidade + valor da linha (nunca franquia nem valor
    unitario). Em mes aberto o total_geral dele sai SEM o adicional, para a
    conta bater com o que esta na tela.
    """
    f = payload.get("fatura")
    payload.pop("recebimentos_list", None)
    if not isinstance(f, dict):
        return
    rec = f.pop("recebimentos", None) or {}
    adicional = float(rec.get("adicional") or 0.0)
    if adicional <= 0:
        return
    if payload.get("status") == "closed":
        f["recebimentos"] = {"qtd": rec.get("qtd"), "adicional": adicional}
    else:
        f["total_geral"] = calc.r2(float(f.get("total_geral") or 0.0) - adicional)
    # a franquia/valor unitario vivem em params (ja escondido do seller)


def _mask_skus_for_seller(payload: dict) -> None:
    """
    SKUs com saldo (30/11/2026), mesma regra do recebimento: para o SELLER a
    quantidade e o adicional so aparecem com o mes FECHADO; em mes aberto o
    total_geral dele sai SEM o adicional. Franquia e valor ele ve em `params`.
    """
    f = payload.get("fatura")
    if not isinstance(f, dict):
        return
    sk = f.pop("skus", None) or {}
    adicional = float(sk.get("adicional") or 0.0)
    if adicional <= 0:
        return
    if payload.get("status") == "closed":
        f["skus"] = {"qtd": sk.get("qtd"), "adicional": adicional}
    else:
        f["total_geral"] = calc.r2(float(f.get("total_geral") or 0.0) - adicional)


def _seller_doc_payload(payload: dict) -> dict:
    """PDF/Excel do seller: mesma mascara de recebimentos e SKUs do JSON dele."""
    # 12/11/2026: franquia/valor de recebimento agora ficam visiveis (igual ao portal).
    _mask_receipts_for_seller(payload)
    _mask_skus_for_seller(payload)
    seller_boxes.rename_payload(payload, payload.get("box_labels") or {}, both=False)
    return payload


def _strip_for_seller(payload: dict) -> dict:
    _mask_receipts_for_seller(payload)
    _mask_skus_for_seller(payload)
    seller_boxes.rename_payload(payload, payload.get("box_labels") or {}, both=False)
    for k in _SELLER_HIDDEN_TOP:
        payload.pop(k, None)
    fatura = payload.get("fatura")
    if isinstance(fatura, dict):
        for k in _SELLER_HIDDEN_FATURA:
            fatura.pop(k, None)
    return payload


@router.get("/my/{ref_month}")
def get_my_closing(
    ref_month: str,
    current_user: models.User = Depends(require_authenticated),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _my_seller(db, current_user)
    return _strip_for_seller(_build_payload(db, seller, ref_month))


@router.get("/my/{ref_month}/pdf")
def my_closing_pdf(
    ref_month: str,
    current_user: models.User = Depends(require_authenticated),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _my_seller(db, current_user)
    payload = _seller_doc_payload(_build_payload(db, seller, ref_month))
    buf = io.BytesIO(docs.invoice_pdf_bytes(payload))
    fname = f"fatura_{_ascii(payload['seller_name'])}_{ref_month}.pdf"
    return StreamingResponse(buf, media_type="application/pdf",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})


@router.get("/my/{ref_month}/excel")
def my_closing_excel(
    ref_month: str,
    current_user: models.User = Depends(require_authenticated),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    seller = _my_seller(db, current_user)
    payload = _seller_doc_payload(_build_payload(db, seller, ref_month))
    buf = io.BytesIO(docs.invoice_xlsx_bytes(payload))
    fname = f"fatura_{_ascii(payload['seller_name'])}_{ref_month}.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


# ── recebimentos de carga do mês (aba do Financeiro, 23/10/2026) ──────────────

def _receipts_row(db: Session, seller: models.Seller, ref_month: str) -> dict:
    """Recebimentos de um seller num mês: mês fechado lê o snapshot, aberto é ao vivo."""
    closing = db.query(models.BillingMonthlyClosing).filter(
        models.BillingMonthlyClosing.seller_id == seller.id,
        models.BillingMonthlyClosing.ref_month == ref_month,
    ).first()
    if closing and closing.status == "closed":
        frozen = calc.read_frozen(db, closing)
        rec = frozen["fatura"]["recebimentos"]
        items = frozen.get("recebimentos_list") or []
        status = "closed"
    else:
        params = calc.default_params_for_seller(db, seller.id)
        items = calc.list_month_receipts(db, seller.id, ref_month)
        rec = calc.receipts_charge(params, len(items))
        status = "open"
    unit = seller.unit
    return {
        "seller_id": seller.id,
        "seller_name": seller.trade_name or seller.name,
        "unit_id": seller.unit_id,
        "unit_name": unit.name if unit else None,
        "active": seller.active,
        "status": status,
        "qtd": rec["qtd"], "franquia": rec["franquia"],
        "valor_unit": rec["valor_unit"], "adicional": rec["adicional"],
        "items": items,
    }


@router.get("/receipts/{ref_month}")
def get_month_receipts(
    ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    """Aba "Recebimentos" do Financeiro: sellers com recebimento no mês + adicional."""
    _check_month(ref_month)
    if not 1 <= int(ref_month[5:7]) <= 12:
        raise HTTPException(400, "Mês inválido")
    start, end = calc.month_range(ref_month)
    ids = {
        r[0] for r in db.query(models.InboundAppointment.seller_id).filter(
            models.InboundAppointment.received_at.isnot(None),
            models.InboundAppointment.received_at >= start,
            models.InboundAppointment.received_at <= end,
        ).distinct().all()
    }
    # mês fechado: o snapshot manda (inclui seller que depois ficou sem a linha ao vivo)
    ids |= {
        r[0] for r in db.query(models.BillingMonthlyClosing.seller_id).filter(
            models.BillingMonthlyClosing.ref_month == ref_month,
            models.BillingMonthlyClosing.status == "closed",
            models.BillingMonthlyClosing.n_recebimentos > 0,
        ).all()
    }
    sellers = (
        db.query(models.Seller).options(joinedload(models.Seller.unit))
        .filter(models.Seller.id.in_(ids or [-1])).all()
    )
    rows = [_receipts_row(db, s, ref_month) for s in sellers]
    rows.sort(key=lambda r: (r["unit_name"] is None, (r["unit_name"] or "").lower(), r["seller_name"].lower()))
    return {
        "ref_month": ref_month,
        "rows": rows,
        "total_qtd": sum(r["qtd"] for r in rows),
        "total_adicional": calc.r2(sum(r["adicional"] for r in rows)),
    }


# ── SKUs com saldo do mês (aba do Financeiro, 30/11/2026) ───────────────────

@router.get("/skus/{ref_month}")
def get_month_skus(
    ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    """Aba "SKUs": todos os sellers ativos + quem tem fechamento com a cobrança.

    Mês fechado lê o snapshot; aberto usa a contagem de agora. `qtd` nulo =
    fechamento sem a cobrança. Mês anterior ao início da regra: lista vazia.
    """
    _check_month(ref_month)
    if not 1 <= int(ref_month[5:7]) <= 12:
        raise HTTPException(400, "Mês inválido")
    if not calc.skus_apply(ref_month):
        return {"ref_month": ref_month, "aplica": False, "inicio": calc.SKU_CHARGE_START,
                "rows": [], "total_qtd": 0, "total_adicional": 0.0}

    closed = {
        c.seller_id: c for c in db.query(models.BillingMonthlyClosing).filter(
            models.BillingMonthlyClosing.ref_month == ref_month,
            models.BillingMonthlyClosing.status == "closed",
        ).all()
    }
    with_charge = [sid for sid, c in closed.items() if c.n_skus is not None]
    sellers = (
        db.query(models.Seller).options(joinedload(models.Seller.unit))
        .filter(or_(models.Seller.active == True,  # noqa: E712
                    models.Seller.id.in_(with_charge or [-1])))
        .all()
    )
    counts = calc.count_billable_skus(db)
    params_rows = {p.seller_id: p for p in db.query(models.BillingSellerParams).all()}

    rows = []
    for seller in sellers:
        closing = closed.get(seller.id)
        if closing is not None:
            charged = closing.n_skus is not None
            data = {
                "qtd": closing.n_skus if charged else None,
                "franquia": int(closing.franquia_skus or 0) if charged else 0,
                "valor_unit": calc.r2(closing.valor_sku_adicional) if charged else 0.0,
                "adicional": calc.r2(closing.t_skus) if charged else 0.0,
            }
        else:
            row = params_rows.get(seller.id)
            params = calc.params_from_obj(row) if row else dict(calc.DEFAULT_PARAMS)
            data = calc.skus_charge(params, counts.get(seller.id, 0))
        unit = seller.unit
        rows.append({
            "seller_id": seller.id,
            "seller_name": seller.trade_name or seller.name,
            "unit_id": seller.unit_id,
            "unit_name": unit.name if unit else None,
            "active": seller.active,
            "status": "closed" if closing is not None else "open",
            **data,
        })
    rows.sort(key=lambda r: (r["unit_name"] is None, (r["unit_name"] or "").lower(), r["seller_name"].lower()))
    return {
        "ref_month": ref_month,
        "aplica": True,
        "inicio": calc.SKU_CHARGE_START,
        "rows": rows,
        "total_qtd": sum(r["qtd"] or 0 for r in rows),
        "total_adicional": calc.r2(sum(r["adicional"] for r in rows)),
    }


# ── consolidado ──────────────────────────────────────────────────────────────

def _sellers_for_month(db: Session, ref_month: str) -> tuple[list[models.Seller], set[int]]:
    """Sellers exibidos no Consolidado do mês.

    Entram: todo seller ATIVO (mesmo sem NF nem fechamento — para não sumir da
    lista, igual o dropdown do Fechamento individual já faz) + qualquer seller
    (ativo ou não) que já tenha NF de saída ou fechamento salvo naquele mês.
    Devolve também o conjunto de ids "com movimento" (NF ou fechamento), que
    `_consolidated_rows` usa para decidir se calcula a fatura ou mostra zerado.
    """
    start, end = calc.month_range(ref_month)
    ids_with_nf = {
        r[0] for r in db.query(models.Order.seller_id).filter(
            models.Order.imported_at >= start,
            models.Order.imported_at <= end,
            models.Order.status != OrderStatus.CANCELLED,
            or_(models.Order.file_type.is_(None), models.Order.file_type != FileType.IMPORT),
            or_(models.Order.for_billing.is_(None), models.Order.for_billing == True),  # noqa: E712
        ).distinct().all()
    }
    ids_with_closing = {
        r[0] for r in db.query(models.BillingMonthlyClosing.seller_id).filter(
            models.BillingMonthlyClosing.ref_month == ref_month
        ).all()
    }
    # Recebimentos de carga (23/10/2026): seller que so teve recebimento no mes
    # tambem precisa ter a fatura calculada (o adicional entra no total).
    ids_with_receipt = {
        r[0] for r in db.query(models.InboundAppointment.seller_id).filter(
            models.InboundAppointment.received_at.isnot(None),
            models.InboundAppointment.received_at >= start,
            models.InboundAppointment.received_at <= end,
        ).distinct().all()
    }
    active_ids = {r[0] for r in db.query(models.Seller.id).filter(models.Seller.active == True).all()}  # noqa: E712
    # SKUs com saldo (30/11/2026): seller ATIVO que passa da franquia deve a
    # cobrança mesmo sem movimento — entra com a fatura completa calculada.
    ids_with_skus: set[int] = set()
    if calc.skus_apply(ref_month):
        counts = calc.count_billable_skus(db)
        for p in db.query(models.BillingSellerParams).filter(
                models.BillingSellerParams.valor_sku_adicional > 0).all():
            if (p.seller_id in active_ids
                    and calc.skus_charge(calc.params_from_obj(p), counts.get(p.seller_id, 0))["adicional"] > 0):
                ids_with_skus.add(p.seller_id)
    movement_ids = ids_with_nf | ids_with_closing | ids_with_receipt | ids_with_skus
    ids = movement_ids | active_ids
    if not ids:
        return [], movement_ids
    sellers = (
        db.query(models.Seller)
        .options(joinedload(models.Seller.unit))
        .filter(models.Seller.id.in_(ids))
        .order_by(models.Seller.trade_name.asc())
        .all()
    )
    return sellers, movement_ids


def _payments_for_month(db: Session, ref_month: str) -> dict:
    """{seller_id: BillingPayment} — anotação manual de pagamento (fora do cálculo)."""
    return {
        p.seller_id: p
        for p in db.query(models.BillingPayment)
        .options(joinedload(models.BillingPayment.paid_by))
        .filter(models.BillingPayment.ref_month == ref_month).all()
    }


def _paid_fields(pay: Optional[models.BillingPayment]) -> dict:
    if pay is None or not pay.paid:
        return {"paid": False, "paid_at": None, "paid_by": None}
    return {
        "paid": True,
        "paid_at": pay.paid_at.isoformat() if pay.paid_at else None,
        "paid_by": pay.paid_by.name if pay.paid_by else None,
    }


def _consolidated_rows(db: Session, ref_month: str) -> list[dict]:
    sellers, movement_ids = _sellers_for_month(db, ref_month)
    payments = _payments_for_month(db, ref_month)
    rows = []
    for seller in sellers:
        unit = seller.unit
        if seller.id in movement_ids:
            payload = _build_payload(db, seller, ref_month)
            f = payload["fatura"]
            rows.append({
                "seller_id": seller.id,
                "seller_name": payload["seller_name"],
                "unit_id": seller.unit_id,
                "unit_name": unit.name if unit else None,
                "active": seller.active,
                "nf_count": payload["n_b2c"] + payload["n_b2b"],
                "b2c": f["subtotal_b2c"],
                "b2b": f["subtotal_b2b"],
                "seguro": f["seguro"],
                "armazenagem": f["armazenagem"],
                "avulsos": f["avulsos"],
                "recebimentos": f["recebimentos"]["adicional"],
                "skus": f["skus"]["adicional"],
                "total": f["total_geral"],
                "status": "fechado" if payload["status"] == "closed"
                          else ("em aberto" if payload["persisted"] else "não iniciado"),
                **_paid_fields(payments.get(seller.id)),
            })
        else:
            # Seller ativo sem NF e sem fechamento salvo neste mês: entra na
            # lista (pedido do dono do sistema), mas sem calcular fatura ao
            # vivo — mostra zerado até alguém abrir o fechamento dele.
            rows.append({
                "seller_id": seller.id,
                "seller_name": seller.trade_name or seller.name,
                "unit_id": seller.unit_id,
                "unit_name": unit.name if unit else None,
                "active": seller.active,
                "nf_count": 0,
                "b2c": 0.0,
                "b2b": 0.0,
                "seguro": 0.0,
                "armazenagem": 0.0,
                "avulsos": 0.0,
                "recebimentos": 0.0,
                "skus": 0.0,
                "total": 0.0,
                "status": "não iniciado",
                **_paid_fields(payments.get(seller.id)),
            })
    # Agrupa por unidade: unidades em ordem alfabética, sellers A–Z dentro de
    # cada uma; seller sem unidade vai para o fim.
    rows.sort(key=lambda r: (
        r["unit_name"] is None,
        (r["unit_name"] or "").lower(),
        r["seller_name"].lower(),
    ))
    return rows


@router.get("/consolidated/{ref_month}")
def get_consolidated(
    ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    rows = _consolidated_rows(db, ref_month)
    return {"ref_month": ref_month, "rows": rows}


@router.put("/consolidated/{ref_month}/paid/{seller_id}")
def set_paid(
    ref_month: str, seller_id: int,
    body: schemas.BillingPaidIn,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    """Anotação manual do financeiro: seller pagou a fatura do mês? Não altera valores."""
    _check_month(ref_month)
    _seller_or_404(db, seller_id)
    pay = db.query(models.BillingPayment).filter(
        models.BillingPayment.seller_id == seller_id,
        models.BillingPayment.ref_month == ref_month,
    ).first()
    if pay is None:
        pay = models.BillingPayment(seller_id=seller_id, ref_month=ref_month)
        db.add(pay)
    pay.paid = bool(body.paid)
    pay.paid_at = now_brasilia() if body.paid else None
    pay.paid_by_id = current_user.id if body.paid else None
    _audit(db, current_user, "SET_PAID" if body.paid else "UNSET_PAID", seller_id,
           {"ref_month": ref_month, "paid": bool(body.paid)})
    db.commit()
    db.refresh(pay)
    return _paid_fields(pay)


@router.get("/consolidated/{ref_month}/excel")
def consolidated_excel(
    ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    rows = _consolidated_rows(db, ref_month)
    buf = io.BytesIO(docs.consolidated_xlsx_bytes(ref_month, rows))
    fname = f"consolidado_{ref_month}.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


@router.get("/consolidated/{ref_month}/pdfs.zip")
def consolidated_zip(
    ref_month: str,
    current_user: models.User = Depends(require_billing_access),
    db: Session = Depends(get_db),
):
    _check_month(ref_month)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        sellers, _ = _sellers_for_month(db, ref_month)
        for seller in sellers:
            payload = _internal_doc_payload(_build_payload(db, seller, ref_month))
            zf.writestr(f"fatura_{_ascii(payload['seller_name'])}_{ref_month}.pdf",
                        docs.invoice_pdf_bytes(payload))
    buf.seek(0)
    fname = f"faturas_{ref_month}.zip"
    return StreamingResponse(buf, media_type="application/zip",
                             headers={"Content-Disposition": f'attachment; filename="{fname}"'})
