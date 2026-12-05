"""Count signed waybill lines by requested delivery date, keeping each supporting event."""

from inbound_records import LOCAL, first, groups, index, proof, ref, rows


def run(inputs):
    requests = index(inputs, "requests")
    events = groups(rows(inputs, "events"), "stopId")
    start, end = str(inputs["startDate"]), str(inputs["endDate"])
    if start > end:
        raise ValueError("起始日期须早于或等于结束日期")
    supplier = rows(inputs, "supplier")[0]
    result = []
    for line in sorted(rows(inputs, "lines"), key=lambda r: r["_key"]):
        req = requests.get(line["requestLineId"])
        sign = first(events.get(line["deliveryStopId"], []), "签到")
        if not req or not sign or not (due := req["arrivalWindowEnd"]):
            continue
        if not start <= due.astimezone(LOCAL).date().isoformat() <= end:
            continue
        if inputs.get("plantCode") and req["plantCode"] != inputs["plantCode"]:
            continue
        result.append(
            dict(
                supplier=ref("Supplier", supplier["_key"]),
                request=ref("InboundRequestLine", req["_key"]),
                line=ref("WaybillLine", line["_key"]),
                event=ref("StopEvent", sign["_key"]),
                requestLineId=req["_key"],
                deliveryStopId=line["deliveryStopId"],
                stopId=sign["stopId"],
                occurredAt=sign["occurredAt"],
                arrivalWindowEnd=due,
                onTime=sign["occurredAt"] <= due,
                sourceRecords=[proof(req), proof(line), proof(sign)],
            )
        )
    arrived = len(result)
    on_time = sum(r["onTime"] for r in result)
    if not result:
        result.append(
            dict(
                supplier=ref("Supplier", supplier["_key"]),
                sourceRecords=[],
                request=None,
                line=None,
                event=None,
                requestLineId=None,
                deliveryStopId=None,
                stopId=None,
                occurredAt=None,
                arrivalWindowEnd=None,
                onTime=None,
            )
        )
    for r in result:
        r.update(
            arrivedCount=arrived,
            onTimeCount=on_time,
            lateCount=arrived - on_time,
            summary=f"已到 {arrived} 票，准时 {on_time} 票，晚到 {arrived - on_time} 票。",
        )
    return result
