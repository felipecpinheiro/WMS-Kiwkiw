"""
CORRECAO PONTUAL (2a) — 18/12/2026 — pedido do Felipe TI.
Qolor: NFs para CANCELADA (so status, SEM estorno de estoque — o acerto foi feito
a mao) e NFs interrompidas para CONCLUIDA. Roda UMA UNICA VEZ no arranque
(trava em app_settings). TEMPORARIO: apagar com a chamada em main.py.
"""
import json
from sqlalchemy import or_
from backend import models
from backend.database import SessionLocal

ONEOFF_KEY = "oneoff_qolor_ajuste_20261218b"
CANCELAR = ["24064", "23618", "23575", "23489", "22959", "21677"]
CONCLUIR = ["23538", "20304", "23274", "24082", "24711", "22993", "25452", "3875",
            "24900", "24926", "25534"]
S = models.OrderStatus


def run_oneoff_qolor_b():
    db = SessionLocal()
    try:
        if db.query(models.AppSetting).filter(models.AppSetting.key == ONEOFF_KEY).first():
            return
        db.add(models.AppSetting(key=ONEOFF_KEY, value="rodando"))
        db.flush()

        sellers = db.query(models.Seller).filter(or_(
            models.Seller.name.ilike("%qolor%"), models.Seller.trade_name.ilike("%qolor%"))).all()
        if len(sellers) != 1:
            msg = f"seller Qolor nao unico ({[s.id for s in sellers]}), nada alterado"
            db.query(models.AppSetting).filter(models.AppSetting.key == ONEOFF_KEY).update({"value": msg})
            db.commit()
            print(f"[oneoff qolor b] {msg}", flush=True)
            return
        seller = sellers[0]

        orders = db.query(models.Order).filter(
            models.Order.seller_id == seller.id, models.Order.nf_number.in_(CANCELAR + CONCLUIR)).all()
        by_nf = {}
        for o in orders:
            by_nf.setdefault(o.nf_number, []).append(o)

        feitas, puladas = [], []
        plano = [(nf, (S.INTERRUPTED, S.COMPLETED), S.CANCELLED) for nf in CANCELAR] + \
                [(nf, (S.INTERRUPTED,), S.COMPLETED) for nf in CONCLUIR]
        for nf, aceitos, novo in plano:
            lst = by_nf.get(nf, [])
            cand = [o for o in lst if o.status in aceitos]
            if not lst:
                puladas.append(f"{nf}:nao encontrada")
            elif not cand:
                puladas.append(f"{nf}:status {[o.status.value for o in lst]}")
            elif len(cand) > 1:
                puladas.append(f"{nf}:repetida {[o.id for o in cand]}")
            else:
                o = cand[0]
                de = o.status.value
                o.status = novo
                db.add(models.AuditLog(
                    entity_type="Order", entity_id=o.id, action="UPDATE",
                    detail=json.dumps({"nf_number": nf, "de": de, "para": novo.value,
                                       "obs": "Status alterado manualmente por Felipe TI (sem mexer em estoque)"},
                                      ensure_ascii=False)))
                feitas.append(f"{nf}->{novo.value}(id {o.id})")

        resumo = f"alteradas={len(feitas)} puladas={len(puladas)}"
        db.query(models.AppSetting).filter(models.AppSetting.key == ONEOFF_KEY).update({"value": resumo})
        db.commit()
        print(f"[oneoff qolor b] seller {seller.id} {resumo}", flush=True)
        print(f"[oneoff qolor b] alteradas: {', '.join(feitas) or '-'}", flush=True)
        print(f"[oneoff qolor b] puladas: {', '.join(puladas) or '-'}", flush=True)
    except Exception as e:
        db.rollback()
        print(f"[oneoff qolor b] ERRO, nada alterado: {e!r}", flush=True)
    finally:
        db.close()
