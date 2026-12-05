"""Pair measured shipment timings with the reports actually visible for the same trip."""

from inbound_records import groups, index, proof, ref, rows
from trace_delay import run as trace_stages


def run(inputs):
    lines = index(inputs, "lines")
    reports = groups(rows(inputs, "reports"), "tripId")
    result = []
    for stage in trace_stages(inputs):
        trip = lines[stage["line"]["primaryKey"]]["tripId"]
        visible = sorted(reports.get(trip, []), key=lambda r: (r["reportedAt"], r["_key"]))
        if not visible:
            result.append(
                dict(
                    stage,
                    exception=None,
                    reportedAt=None,
                    reportedBy=None,
                    exceptionType=None,
                    description=None,
                    reportStatus="截至该时点没有运输异常上报",
                )
            )
        for report in visible:
            result.append(
                dict(
                    stage,
                    exception=ref("TransportException", report["_key"]),
                    reportedAt=report["reportedAt"],
                    reportedBy=report["reportedBy"],
                    exceptionType=report["exceptionType"],
                    description=report["description"],
                    reportStatus="已上报",
                    sourceRecords=[*stage["sourceRecords"], proof(report)],
                )
            )
    return result
