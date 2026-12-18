"""
CORRECAO PONTUAL — 18/12/2026 — pedido do Felipe TI.
Passa NFs INTERROMPIDAS da Qolor para CONCLUIDAS, UMA UNICA VEZ, no arranque.
Trava: chave em app_settings (unica). Ja existindo, nao faz nada.
Nao mexe em estoque, bipagem, caixa nem faturamento.
TEMPORARIO: apagar este arquivo e a chamada em main.py depois de validar.
"""
import json
from sqlalchemy import or_
from backend import models
from backend.database import SessionLocal

ONEOFF_KEY = "oneoff_qolor_concluir_20261218"
NFS = ["22993", "23618", "23575", "25452", "3875", "22959", "23489", "23538", "20304",
       "23274", "24900", "24082", "21677", "24711", "24064", "24926"]


def run_oneoff_qolor():
    db = SessionLocal()
    try:
        if db.query(models.AppSetting).filter(models.AppSetting.key == ONEOFF_KEY).first():
            return
        # grava a trava primeiro (chave unica): se outro processo correr junto, um falha e desfaz
        db.add(models.AppSetting(key=ONEOFF_KEY, value="rodando"))
        db.flush()

        sellers = db.query(models.Seller).filter(or_(
            models.Seller.name.ilike("%qolor%"), models.Seller.trade_name.ilike("%qolor%"))).all()
        if len(sellers) != 1:
            msg = f"seller Qolor nao unico ({[s.id for s in sellers]}), nada alterado"
            db.query(models.AppSetting).filter(models.AppSetting.key == ONEOFF_KEY).update({"value": msg})
            db.commit()
            print(f"[oneoff qolor] {msg}", flush=True)
            return
        seller = sellers[0]

        orders = db.query(models.Order).filter(
            models.Order.seller_id == seller.id, models.Order.nf_number.in_(NFS)).all()
        by_nf = {}
        for o in orders:
            by_nf.setdefault(o.nf_number, []).append(o)

        alteradas, puladas = [], []
        for nf in NFS:
            lst = by_nf.get(nf, [])
            inter = [o for o in lst if o.status == models.OrderStatus.INTERRUPTED]
            if not lst:
                puladas.append(f"{nf}:nao encontrada")
            elif not inter:
                puladas.append(f"{nf}:nao interrompida")
            elif len(inter) > 1:
                puladas.append(f"{nf}:interrompida repetida {[o.id for o in inter]}")
            else:
                o = inter[0]
                o.status = models.OrderStatus.COMPLETED
                db.add(models.AuditLog(
                    entity_type="Order", entity_id=o.id, action="UPDATE",
                    detail=json.dumps({"nf_number": nf, "de": "interrupted", "para": "completed",
                                       "obs": "Status alterado para Concluido manualmente por Felipe TI"},
                                      ensure_ascii=False)))
                alteradas.append(f"{nf}(id {o.id})")

        resumo = f"alteradas={len(alteradas)} puladas={len(puladas)}"
        db.query(models.AppSetting).filter(models.AppSetting.key == ONEOFF_KEY).update({"value": resumo})
        db.commit()
        print(f"[oneoff qolor] seller {seller.id} {resumo}", flush=True)
        print(f"[oneoff qolor] alteradas: {', '.join(alteradas) or '-'}", flush=True)
        print(f"[oneoff qolor] puladas: {', '.join(puladas) or '-'}", flush=True)
    except Exception as e:
        db.rollback()
        print(f"[oneoff qolor] ERRO, nada alterado: {e!r}", flush=True)
    finally:
        db.close()
