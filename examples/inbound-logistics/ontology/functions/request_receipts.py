"""Read individual visible warehouse slips for a material and a plant's demand date."""

from inbound_records import LOCAL, index, proof, ref, rows


def run(inputs):
    requests = index(inputs, "requests")
    lines = index(inputs, "lines")
    result = []
    for slip in sorted(rows(inputs, "receipts"), key=lambda r: (r["receivedAt"], r["_key"])):
        line = lines.get(slip["waybillLineId"])
        req = requests.get(line["requestLineId"]) if line else None
        if not req or not (due := req["arrivalWindowEnd"]):
            continue
        if str(inputs["serviceDate"]) != due.astimezone(LOCAL).date().isoformat():
            continue
        if req["materialId"] != inputs["materialId"]:
            continue
        result.append(
            dict(
                request=ref("InboundRequestLine", req["_key"]),
                line=ref("WaybillLine", line["_key"]),
                receipt=ref("GoodsReceiptLine", slip["_key"]),
                arrivalWindowEnd=due,
                receiptNo=slip["receiptNo"],
                receivedAt=slip["receivedAt"],
                receivedQuantity=slip["receivedQuantity"],
                unit=slip["unit"],
                damagedQuantity=slip["damagedQuantity"],
                shortQuantity=slip["shortQuantity"],
                sourceRecords=[proof(req), proof(line), proof(slip)],
            )
        )
    return result
