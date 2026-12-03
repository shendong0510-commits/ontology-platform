"""Compute gate and unload waits per delivery visit, using the dispatch at arrival."""

from inbound_records import first, groups, index, minutes, moment, proof, ref, rows


def run(inputs):
    cutoff = moment(inputs["asOf"])
    events = groups(
        [
            e
            for name in ("checkins", "entries", "unloadStarts", "unloadEnds")
            for e in rows(inputs, name)
        ],
        "stopId",
    )
    assignments = groups(rows(inputs, "assignments"), "tripId")
    vehicles = index(inputs, "vehicles")
    result = []
    for stop in rows(inputs, "stops"):
        if stop["stopKind"] != "交货":
            continue
        log = events.get(stop["_key"], [])
        checkin = first(log, "签到")
        gate = first(log, "进门")
        if not checkin or first(log, "开始卸货") or first(log, "卸货完成"):
            continue
        begin = (gate or checkin)["occurredAt"]
        wait = minutes(cutoff, begin)
        candidates = [
            r
            for r in assignments.get(stop["tripId"], [])
            if r["effectiveFrom"] is not None
            and r["effectiveFrom"] <= checkin["occurredAt"]
            and (r["effectiveTo"] is None or checkin["occurredAt"] < r["effectiveTo"])
        ]
        vehicle = candidates[0]["vehicleId"] if len(candidates) == 1 else None
        state = "等卸货" if gate else "等进门"
        if gate and gate["occurredAt"] < checkin["occurredAt"]:
            state = "作业顺序待核"
            wait = None
        result.append(
            dict(
                stop=ref("TripStop", stop["_key"]),
                trip=ref("TransportTrip", stop["tripId"]),
                vehicle=ref("Vehicle", vehicle),
                plateNo=vehicles.get(vehicle, {}).get("plateNo"),
                vehicleStatus="已核实"
                if vehicle
                else "多条派车记录重叠"
                if len(candidates) > 1
                else "缺少有效派车记录",
                status=state,
                checkInAt=checkin["occurredAt"],
                gateAt=gate["occurredAt"] if gate else None,
                lastEvent=(gate or checkin)["eventKind"],
                waitStart=begin,
                waitMinutes=wait,
                sourceRecords=[
                    proof(stop),
                    proof(checkin),
                    *([proof(gate)] if gate else []),
                    *(proof(x) for x in candidates),
                ],
            )
        )
    return sorted(
        result,
        key=lambda x: (x["waitMinutes"] is None, -(x["waitMinutes"] or 0), x["stop"]["primaryKey"]),
    )
