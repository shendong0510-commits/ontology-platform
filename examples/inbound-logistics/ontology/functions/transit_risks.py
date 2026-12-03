"""Outstanding departed cargo is assessed using the latest known delivery-stop forecast."""

from inbound_records import groups, index, minutes, proof, ref, rows


def run(inputs):
    requests = index(inputs, "requests")
    departures = groups(rows(inputs, "departures"), "stopId")
    arrivals = groups(rows(inputs, "arrivals"), "stopId")
    updates = groups(rows(inputs, "updates"), "stopId")
    trips = index(inputs, "trips")
    carriers = index(inputs, "carriers")
    materials = index(inputs, "materials")
    result = []
    for line in rows(inputs, "lines"):
        request = requests.get(line["requestLineId"])
        dep = departures.get(line["pickupStopId"], [])
        if request is None or not dep or arrivals.get(line["deliveryStopId"]):
            continue
        latest = updates.get(line["deliveryStopId"], [])
        changed = max((x["updatedAt"] for x in latest), default=None)
        reports = sorted((x for x in latest if x["updatedAt"] == changed), key=lambda x: x["_key"])
        estimates = {x["estimatedArrivalAt"] for x in reports}
        eta = next(iter(estimates)) if len(estimates) == 1 else None
        due = request["arrivalWindowEnd"]
        delay = minutes(eta, due)
        if eta is not None and due is not None and eta <= due:
            continue
        status = (
            "预计晚到"
            if delay is not None
            else "缺少到货截止时间"
            if due is None
            else "同一时刻预测冲突"
            if len(estimates) > 1
            else "缺少有效到厂预测"
        )
        carrier = trips.get(line["tripId"], {}).get("operatingCarrierId")
        mat = request["materialId"]
        result.append(
            dict(
                line=ref("WaybillLine", line["_key"]),
                request=ref("InboundRequestLine", request["_key"]),
                deliveryStop=ref("TripStop", line["deliveryStopId"]),
                materialName=materials.get(mat, {}).get("materialName"),
                carrier=ref("Carrier", carrier),
                carrierName=carriers.get(carrier, {}).get("carrierName"),
                loadedQuantity=line["loadedQuantity"],
                unit=line["unit"],
                departedAt=min(e["occurredAt"] for e in dep),
                dueAt=due,
                eta=eta,
                updatedAt=changed,
                delayMinutes=delay,
                status=status,
                sourceRecords=[
                    proof(line),
                    proof(request),
                    *(proof(x) for x in dep),
                    *(proof(x) for x in reports),
                ],
            )
        )
    return sorted(
        result,
        key=lambda x: (
            x["delayMinutes"] is None,
            -(x["delayMinutes"] or 0),
            x["line"]["primaryKey"],
        ),
    )
