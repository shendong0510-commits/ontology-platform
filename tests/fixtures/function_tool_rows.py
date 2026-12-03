"""A compact, deterministic result list for MCP projection tests."""


def run(inputs):
    statuses = ("short", "insufficient", "ready")
    return [
        {
            "status": statuses[index % len(statuses)],
            "quantity": f"{index}.250",
            "observedAt": inputs["asOf"] or "2032-04-13T08:00:00.000Z",
            "book": {"objectType": "BookItem", "primaryKey": "BK-001"},
        }
        for index in range(40)
    ]
