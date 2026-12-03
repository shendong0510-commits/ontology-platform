"""Trace each shipment split using the pickup and delivery stops assigned to that line."""

from inbound_records import first, groups, index, minutes, proof, ref, rows, when


def run(inputs):
    reqs = rows(inputs, "request")
    if not reqs:
        return []
    req = reqs[0]
    pickup = index(inputs, "pickup")
    delivery = index(inputs, "delivery")
    p_events = groups(rows(inputs, "pickupEvents"), "stopId")
    d_events = groups(rows(inputs, "deliveryEvents"), "stopId")
    trips = index(inputs, "trips")
    suppliers = index(inputs, "suppliers")
    carriers = index(inputs, "carriers")
    result = []
    for line in sorted(rows(inputs, "lines"), key=lambda r: r["_key"]):
        p = pickup.get(line["pickupStopId"], {})
        d = delivery.get(line["deliveryStopId"], {})
        trip = trips.get(line["tripId"], {})
        sign = first(p_events.get(p.get("_key"), []), "签到")
        depart = first(p_events.get(p.get("_key"), []), "发车")
        arrive = first(d_events.get(d.get("_key"), []), "签到")
        pd = p.get("appointmentEnd")
        plan = trip.get("plannedDepartureAt") if p.get("stopSequence") == 1 else None
        due = req["arrivalWindowEnd"]
        pm = minutes(when(sign), pd)
        dm = minutes(when(depart), plan)
        am = minutes(when(arrive), due)
        if pm is not None and when(sign) > pd:
            stage = "提货签到"
        elif dm is not None and when(depart) > plan:
            stage = "提货发车"
        elif am is not None and when(arrive) > due:
            stage = "到厂签到"
        elif am is None or pm is None:
            stage = "记录不足"
        else:
            stage = "已核实节点未晚点"
        gaps = []
        for label, value in [
            ("提货预约截止", pd),
            ("提货签到", when(sign)),
            ("提货发车", when(depart)),
            ("到厂签到", when(arrive)),
            ("要货截止", due),
        ]:
            if value is None:
                gaps.append(label)
        supplier = suppliers.get(req["supplierId"], {}).get("supplierName") or "供应商"
        carrier = (
            carriers.get(trip.get("operatingCarrierId"), {}).get("carrierName") or "执行承运商"
        )
        contact = (supplier + "、" + carrier) if stage == "提货签到" else carrier
        result.append(
            dict(
                line=ref("WaybillLine", line["_key"]),
                request=ref("InboundRequestLine", req["_key"]),
                pickupStop=ref("TripStop", p.get("_key")),
                deliveryStop=ref("TripStop", d.get("_key")),
                pickupDeadline=pd,
                pickupCheckIn=when(sign),
                pickupDelayMinutes=pm,
                plannedDeparture=plan,
                departedAt=when(depart),
                departureDelayMinutes=dm,
                arrivalDeadline=due,
                arrivalCheckIn=when(arrive),
                arrivalDelayMinutes=am,
                transitMinutes=minutes(when(arrive), when(depart)),
                earliestObservedStage=stage,
                contact=contact,
                missingRecords=gaps,
                sourceRecords=[proof(x) for x in [req, line, p, sign, depart, d, arrive] if x],
            )
        )
    return result
