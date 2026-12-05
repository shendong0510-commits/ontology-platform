"""Review one receipt using the WMS, QMS and SRM records visible at the requested time."""

from inbound_records import ZERO, amount, proof, ref, rows, total


def quality(receipt, decisions):
    received = amount(receipt["receivedQuantity"])
    damaged = amount(receipt["damagedQuantity"])
    accepted = total([d for d in decisions if d["decision"] == "让步接收"], "quantity")
    returned = total([d for d in decisions if d["decision"] == "退货"], "quantity")
    decided = total(decisions, "quantity")
    units_match = all(d["unit"] == receipt["unit"] for d in decisions)
    quantities_known = all(d["quantity"] is not None for d in decisions)
    valid = (
        units_match
        and quantities_known
        and received is not None
        and damaged is not None
        and ZERO <= decided <= damaged <= received
    )
    pending = damaged - decided if valid else None
    if pending is None:
        status = "数量待核"
    elif not damaged:
        status = "无破损"
    elif not decisions:
        status = "截至该时点没有质检结论"
    else:
        status = "部分待处理" if pending else "已处置"
    return {
        "usableQuantity": received - damaged + accepted if valid else None,
        "pendingQualityQuantity": pending,
        "qualityStatus": status,
        "concessionQuantity": accepted if units_match and quantities_known else None,
        "returnQuantity": returned if units_match and quantities_known else None,
        "dispositionCount": len(decisions),
    }


def run(inputs):
    receipts = rows(inputs, "receipt")
    if not receipts:
        return []
    (receipt,) = receipts
    decisions = sorted(rows(inputs, "dispositions"), key=lambda r: (r["decidedAt"], r["_key"]))
    promises = sorted(rows(inputs, "commitments"), key=lambda r: (r["committedAt"], r["_key"]))
    common = {
        "receiptLine": ref("GoodsReceiptLine", receipt["_key"]),
        "unit": receipt["unit"],
        "receivedQuantity": receipt["receivedQuantity"],
        "shortQuantity": receipt["shortQuantity"],
        "damagedQuantity": receipt["damagedQuantity"],
        **quality(receipt, decisions),
        "commitmentCount": len(promises),
    }
    sources = [proof(receipt), *(proof(row) for row in decisions)]
    if not promises:
        return [
            {
                **common,
                "commitment": None,
                "committedQuantity": None,
                "commitmentUnit": None,
                "promisedArrivalAt": None,
                "shipmentStatus": None,
                "sourceRecords": sources,
            }
        ]
    return [
        {
            **common,
            "commitment": ref("ReplenishmentCommitment", promise["_key"]),
            "committedQuantity": promise["committedQuantity"],
            "commitmentUnit": promise["unit"],
            "promisedArrivalAt": promise["promisedArrivalAt"],
            "shipmentStatus": "已发运" if promise["replenishmentWaybillLineId"] else "尚未发运",
            "sourceRecords": [*sources, proof(promise)],
        }
        for promise in promises
    ]
