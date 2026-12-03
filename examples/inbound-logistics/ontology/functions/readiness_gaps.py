"""Supplier feedback is incremental, at the time it was both confirmed and known."""

from datetime import date

from inbound_records import LOCAL, ZERO, amount, groups, index, proof, ref, rows, total


def run(inputs):
    day = (
        date.fromisoformat(inputs["serviceDate"])
        if isinstance(inputs["serviceDate"], str)
        else inputs["serviceDate"]
    )
    ready = groups(rows(inputs, "readiness"), "requestLineId")
    suppliers = index(inputs, "suppliers")
    materials = index(inputs, "materials")
    result = []
    for r in rows(inputs, "requests"):
        due = r["arrivalWindowEnd"]
        if due is None or due.astimezone(LOCAL).date() != day:
            continue
        feedback = ready.get(r["_key"], [])
        unit = r["unit"]
        demand = amount(r["requestedQuantity"])
        inconsistent = (
            not unit
            or demand is None
            or any(v["unit"] != unit or v["readyQuantity"] is None for v in feedback)
        )
        confirmed = None if inconsistent else total(feedback, "readyQuantity")
        gap = None if inconsistent else max(ZERO, demand - confirmed)
        if gap == ZERO:
            continue
        sup = r["supplierId"]
        mat = r["materialId"]
        result.append(
            dict(
                request=ref("InboundRequestLine", r["_key"]),
                supplier=ref("Supplier", sup),
                supplierName=suppliers.get(sup, {}).get("supplierName"),
                material=ref("Material", mat),
                materialName=materials.get(mat, {}).get("materialName"),
                dueAt=due,
                requestedQuantity=demand,
                confirmedQuantity=confirmed,
                gapQuantity=gap,
                unit=unit,
                status="数量或单位待核"
                if inconsistent
                else "尚无备妥反馈"
                if not feedback
                else "部分备妥",
                feedbackCount=len(feedback),
                sourceRecords=[
                    proof(r),
                    *(proof(x) for x in sorted(feedback, key=lambda z: z["_key"])),
                ],
            )
        )
    return sorted(result, key=lambda x: (x["dueAt"], x["request"]["primaryKey"]))
