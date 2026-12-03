"""Reconcile receipts by waybill line without counting damaged stock twice."""

from inbound_records import ZERO, amount, groups, index, proof, ref, rows, total


def known_total(slips, field, compatible):
    if compatible and any(slip[field] is not None for slip in slips):
        return total(slips, field)
    return None


def run(inputs):
    receipts = groups(rows(inputs, "receipts"), "waybillLineId")
    warehouses = index(inputs, "warehouses")
    result = []
    for line in sorted(rows(inputs, "lines"), key=lambda r: r["_key"]):
        slips = sorted(receipts.get(line["_key"], []), key=lambda r: (r["receivedAt"], r["_key"]))
        unit = line["unit"]
        loaded = amount(line["loadedQuantity"])
        compatible = bool(unit) and all(r["unit"] == unit for r in slips)

        received = known_total(slips, "receivedQuantity", compatible)
        short = known_total(slips, "shortQuantity", compatible)
        damaged = known_total(slips, "damagedQuantity", compatible)
        incomplete = any(r["receivedQuantity"] is None for r in slips)
        pending = (
            None
            if not compatible or loaded is None or incomplete
            else max(ZERO, loaded - (received or ZERO) - (short or ZERO))
        )
        confirmed = []
        if short is not None and short > 0:
            confirmed.append("短收")
        if damaged is not None and damaged > 0:
            confirmed.append("破损")
        status = (
            "已确认" + "、".join(confirmed)
            if confirmed
            else "单位待核"
            if not compatible
            else "未签收"
            if not slips
            else "差额待核"
            if pending is None or pending > 0
            else "已收齐"
        )
        result.append(
            dict(
                line=ref("WaybillLine", line["_key"]),
                loadedQuantity=loaded,
                receivedQuantity=received,
                shortQuantity=short,
                damagedQuantity=damaged,
                pendingQuantity=pending,
                unit=unit,
                status=status,
                receiptCount=len({r["receiptNo"] for r in slips if r["receiptNo"]}),
                receiptLineCount=len(slips),
                receiptNumbers=list(dict.fromkeys(r["receiptNo"] for r in slips if r["receiptNo"])),
                receiptLineIds=[r["_key"] for r in slips],
                warehouseNames=list(
                    dict.fromkeys(
                        warehouses[r["warehouseId"]]["warehouseName"]
                        for r in slips
                        if r["warehouseId"] in warehouses
                    )
                ),
                sourceRecords=[proof(line), *(proof(x) for x in slips)],
            )
        )
    return result
