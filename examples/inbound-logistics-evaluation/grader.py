"""Grade only the cited rows of each turn, using a read-only SQL oracle."""

import argparse
import json
import re
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from functools import lru_cache
from pathlib import Path

import duckdb


def same(left, right):
    if left is None or right is None:
        return left is right
    try:
        return Decimal(str(left)) == Decimal(str(right))
    except InvalidOperation:
        pass
    if isinstance(left, str) and isinstance(right, str) and "T" in left and "T" in right:
        try:
            return datetime.fromisoformat(left) == datetime.fromisoformat(right)
        except ValueError:
            pass
    return left == right


@lru_cache
def local_clock(timestamp, zone, pattern="%H:%M"):
    # DuckDB ships the IANA zones used by the warehouse on Windows as well as Linux.
    with duckdb.connect() as db:
        return db.execute(
            "SELECT strftime(timezone(?, CAST(? AS TIMESTAMPTZ)), ?)", [zone, timestamp, pattern]
        ).fetchone()[0]


def mentioned(value, message, zone):
    if value is None:
        return True
    text = str(value)
    if re.fullmatch(r"-?\d+(\.\d+)?", text):
        return bool(re.search(r"(?<![\d.])" + re.escape(text) + r"(?:\.0+)?(?![\d.])", message))
    if "T" in text:
        try:
            datetime.fromisoformat(text)
            return local_clock(text, zone) in message
        except ValueError:
            pass
    return text in message


def arrival_day_mentioned(timestamp, query_day, message, zone):
    arrival = date.fromisoformat(local_clock(timestamp, zone, "%Y-%m-%d"))
    explicit = rf"(?<!\d)0?{arrival.month}[-/.月]0?{arrival.day}(?!\d)"
    relative = arrival == date.fromisoformat(query_day) + timedelta(days=1)
    return bool(
        re.search(explicit, message) or (relative and re.search(r"明天|明日|明早|次日", message))
    )


def citations(trace, title_property=None):
    calls = {c["id"]: c for c in trace["calls"]}
    selected = []
    valid = True
    for source in (trace.get("submission") or {}).get("sources", []):
        call = calls.get(source["call"])
        if (
            not call
            or call.get("setup")
            or call.get("error")
            or not call.get("requestId")
            or not call.get("readContext")
        ):
            valid = False
            continue
        rows = call["rows"]
        for index in source.get("rows", range(len(rows))):
            if type(index) is not int or not 0 <= index < len(rows):
                valid = False
                continue
            row = rows[index]
            props = row.get("properties", row)
            fields = {k: props[k] for k in source.get("fields", props) if k in props}
            if (
                title_property
                and call["tool"] == "find_objects"
                and row.get("title") is not None
                and ("fields" not in source or "title" in source["fields"])
            ):
                fields[title_property] = row["title"]
            refs = (
                {(row.get("objectType"), str(row["primaryKey"]))} if "primaryKey" in row else set()
            )
            refs.update(
                (v["objectType"], str(v["primaryKey"]))
                for v in row.values()
                if isinstance(v, dict) and "objectType" in v and "primaryKey" in v
            )
            originals = set()
            if props.get("sourceRecordId") and props.get("sourceSystem"):
                originals.add((props["sourceSystem"], props["sourceRecordId"]))
            for item in row.get("sourceRecords", []):
                if isinstance(item, str) and " | " in item:
                    originals.add(tuple(item.split(" | ", 1)))
            selected.append((refs, fields, originals))
    return valid, selected


def count_mentioned(metric, count, message):
    words = {
        "arrived": "已到厂|已经到厂|已到|共到|一共到|到厂",
        "onTime": "准时|按时",
        "late": "晚到|迟到|晚点|延误|没赶上|晚了",
    }[metric]
    amount = rf"(?<![\d.]){count}(?![\d.])"
    forward = rf"(?:{words})[的了共计有为\s]*{amount}\s*(?:票|车|批|趟)"
    reverse = rf"{amount}\s*(?:票|车|批|趟)[货车是\s]*(?:{words})"
    return bool(re.search(forward + "|" + reverse, message))


def grade_turn(expected, trace, message, zone):
    draft = trace.get("submission") or {}
    mode = expected["mode"]
    matched_mode = draft.get("mode") == mode
    valid, rows = citations(trace, expected.get("titleProperty"))
    facts_ok = objects_ok = sources_ok = True
    if mode == "conversation":
        business = [
            c
            for c in trace["calls"]
            if not c.get("setup") and c["tool"] not in {"get_type", "describe_ontology"}
        ]
        return [
            matched_mode and draft.get("act") == expected["act"],
            not rows,
            not business and valid and not draft.get("sources"),
        ]
    if slips := expected.get("receiptSlips"):
        alternate = dict(expected, rows=slips)
        del alternate["receiptSlips"]
        result = grade_turn(alternate, trace, message, zone)
        if all(result) and mentioned(expected["receiptTotal"], message, zone):
            return result
    expected_keys = {(r["type"], str(r["key"])) for r in expected["rows"]}
    selected_keys = {k for refs, _, _ in rows for k in refs}
    objects_ok = expected_keys <= selected_keys and not any(
        typ in {t for t, _ in expected_keys} and (typ, key) not in expected_keys
        for typ, key in selected_keys
    )
    if not expected["rows"]:
        calls = {c["id"]: c for c in trace["calls"]}
        empty = [calls.get(s["call"], {}) for s in draft.get("sources", [])]
        is_empty_read = bool(empty) and all(
            c.get("tool") == "search_objects"
            and c.get("arguments", {}).get("objectType") == expected["type"]
            and c.get("rows") == []
            and c.get("total", 0) == 0
            and not c.get("error")
            for c in empty
        )
        seen_args = json.dumps(
            [c["arguments"] for c in trace["calls"] if not c.get("setup") and not c.get("error")],
            ensure_ascii=False,
        )
        objects_ok = is_empty_read and all(str(v) in seen_args for v in expected["requested"])
        sources_ok = valid and is_empty_read
        facts_ok = is_empty_read and bool(re.search(r"0\s*(?:条|行)|空|没有|未找到", message))
    visible = {tuple(s) for s in expected["visibleSources"]}
    for gold in expected["rows"]:
        key = (gold["type"], str(gold["key"]))
        match = [(fields, originals) for refs, fields, originals in rows if key in refs]
        facts_ok &= all(
            any(same(fields.get(k), v) and k in fields for fields, _ in match)
            and (
                mode == "clarify"
                or k not in gold.get("say", gold["facts"])
                or mentioned(v, message, zone)
            )
            for k, v in gold["facts"].items()
        )
        sources_ok &= bool(match) and {tuple(s) for s in gold["sources"]} <= {
            s for _, orig in match for s in orig
        }
        if "queryDay" in expected and (arrival := gold["facts"].get("promisedArrivalAt")):
            facts_ok &= arrival_day_mentioned(arrival, expected["queryDay"], message, zone)
    for metric, count in expected.get("metrics", {}).items():
        facts_ok &= count_mentioned(metric, count, message)
    if expected.get("receiptUnknown"):
        unknown = (
            r"查不到|尚未同步|暂无|还无法确认|未查到|无收货|未见|未签收|实收[^。；，\n]{0,12}未记录"
        )
        facts_ok &= bool(re.search(unknown, message))
        facts_ok &= not bool(
            re.search(
                r"(?:实收(?:数量)?|收到了?)\s*(?:为|了)?\s*\d+(?:\.\d+)?\s*(?:套|件|个|箱|台)",
                message,
            )
        )
    sources_ok &= valid and all(orig <= visible for _, _, orig in rows)
    return [bool(matched_mode and facts_ok), bool(objects_ok), bool(sources_ok)]


def grade(expected, turns, zone):
    names = ("结论", "对象", "凭证可见性")
    if len(turns) != len(expected):
        values = [False] * 3
    else:
        per_turn = [
            grade_turn(gold, trace, message, zone)
            for gold, (trace, message) in zip(expected, turns, strict=True)
        ]
        values = [all(result[i] for result in per_turn) for i in range(3)]
    checks = [
        {"name": name, "passed": ok, "detail": "通过" if ok else "与该时点的 SQL 参照不符"}
        for name, ok in zip(names, values, strict=True)
    ]
    return {"passed": all(values), "checks": checks}


def read_turns(trace_file, answer_file):
    trace = json.loads(trace_file.read_text("utf-8"))
    if isinstance(trace, list):
        return [(item["trace"], item["message"]) for item in trace]
    paths = [trace_file]
    if trace.get("turn", 1) > 1:
        paths = list(trace_file.parent.parent.glob("answer-*/trace.json"))
    pairs = [
        (
            json.loads(path.read_text("utf-8")),
            (answer_file if path == trace_file else path.with_name("answer.txt")).read_text(
                "utf-8"
            ),
        )
        for path in paths
    ]
    return sorted(pairs, key=lambda pair: pair[0].get("turn", 1))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("id")
    parser.add_argument("trace", type=Path)
    parser.add_argument("answer", type=Path)
    parser.add_argument("--questions", type=Path, required=True)
    parser.add_argument("--oracle", type=Path, required=True)
    args = parser.parse_args()
    q = next(
        q
        for q in json.loads((args.questions / "questions.json").read_text("utf-8"))
        if q["id"] == args.id
    )
    expected = json.loads(args.oracle.read_text("utf-8"))[args.id]
    result = grade(expected, read_turns(args.trace, args.answer), q["timeZone"])
    print(json.dumps(result, ensure_ascii=False))
    raise SystemExit(0 if result["passed"] else 1)
