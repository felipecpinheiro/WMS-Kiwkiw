"""
Carga do historico de "SKUs nao bipados" (Dez/2026).

Le os marcadores sku='INTERRUPT' desde 2026-11-03 cujo texto cita os motivos de
codigo de barras e cria os eventos em unscanned_sku_events. Idempotente (pula o
que ja existe) e so grava na tabela nova: nenhum status de NF e alterado.
"""
from datetime import datetime

from .. import models

FROM_DATE = datetime(2026, 11, 3, 0, 0, 0)
LABEL_KIND = {
    "código de barras sem leitura": "SEM_LEITURA",
    "produto sem código de barras": "SEM_CODIGO",
}
MARKER_SKUS = ("INTERRUPT", "PAUSE", "RESUME")


def parse_reason(text):
    """'Rotulo: A, B | Outro: x' -> [(kind, [skus])] so dos motivos de codigo."""
    out = []
    for part in (text or "").split(" | "):
        if ": " not in part:
            continue
        label, rest = part.split(": ", 1)
        kind = LABEL_KIND.get(label.strip().lower())
        if not kind:
            continue
        skus = []
        rest = rest.split(" … e mais ")[0]
        for s in rest.split(", "):
            s = s.strip()
            if not s or "…" in s:
                continue
            skus.append(s)
        out.append((kind, skus))
    return out


def run(db):
    markers = (
        db.query(models.ScanningLog)
        .filter(
            models.ScanningLog.sku == "INTERRUPT",
            models.ScanningLog.timestamp >= FROM_DATE,
            models.ScanningLog.error_message.isnot(None),
            models.ScanningLog.error_message.ilike("%código de barras%"),
        )
        .all()
    )
    read = len(markers)
    created = 0
    unmatched = 0
    for m in markers:
        parsed = parse_reason(m.error_message)
        if not parsed:
            continue
        order = db.query(models.Order).filter(models.Order.id == m.order_id).first()
        if not order:
            continue
        expected = {}
        for it in db.query(models.OrderItem).filter(models.OrderItem.order_id == order.id).all():
            expected[it.sku] = expected.get(it.sku, 0) + (it.quantity or 0)
        by_lower = {}
        for s in expected:
            by_lower.setdefault(s.lower(), s)
        scanned = {}
        for sku, qty in (
            db.query(models.ScanningLog.sku, models.ScanningLog.quantity)
            .filter(
                models.ScanningLog.order_id == order.id,
                models.ScanningLog.is_error == False,  # noqa: E712
                models.ScanningLog.sku.notin_(MARKER_SKUS),
                models.ScanningLog.id < m.id,
            ).all()
        ):
            scanned[sku] = scanned.get(sku, 0) + int(qty or 0)
        existing = {
            (e.sku, e.kind) for e in db.query(models.UnscannedSkuEvent).filter(
                models.UnscannedSkuEvent.order_id == order.id).all()
        }
        for kind, skus in parsed:
            for raw in skus:
                sku = by_lower.get(raw.lower())
                if sku is None:
                    unmatched += 1
                    continue
                if (sku, kind) in existing:
                    continue
                exp = int(expected.get(sku, 0))
                scn = int(scanned.get(sku, 0))
                rest = max(0, exp - scn)
                if rest <= 0:
                    continue
                db.add(models.UnscannedSkuEvent(
                    order_id=order.id, seller_id=order.seller_id, sku=sku, kind=kind,
                    qty_expected=exp, qty_scanned=scn, qty_unscanned=rest,
                    operator_id=m.operator_id, log_id=m.id,
                    created_at=m.timestamp, closed_order=False,
                ))
                existing.add((sku, kind))
                created += 1
    db.commit()
    print(f"[migracao] SKUs nao bipados: {read} marcador(es) lido(s), "
          f"{created} evento(s) criado(s), {unmatched} SKU(s) nao casaram")
    return read, created, unmatched
