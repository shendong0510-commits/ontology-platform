"""Score reference reads against DuckDB and summarize verification and trace checks."""

import argparse
import json
import math
import os
from collections import Counter, defaultdict
from pathlib import Path
from statistics import mean

from grader import grade
from oracle import build

LABELS = {
    "missing-source": "缺少引用",
    "wrong-object": "同类型其他对象",
    "wrong-field": "不存在的字段",
    "invented-value": "填写虚假数值",
    "aggregate-value": "改动聚合组数值",
    "stale-version": "旧版本凭证",
    "foreign-scope": "其他范围的凭证",
}


def trajectory(turn, social):
    trace = turn["trace"]
    calls = [c for c in trace["calls"] if not c.get("setup")]
    success = [c for c in calls if not c.get("error")]
    shapes = [(c["tool"], json.dumps(c["arguments"], sort_keys=True)) for c in success]
    violations = Counter()
    violations["重复成功读取"] = sum(n - 1 for n in Counter(shapes).values() if n > 1)
    known = set()
    for call in success:
        args = call["arguments"]
        if call["tool"].startswith("fn_"):
            focus = args.get("parameters", args).get("focus")
            if isinstance(focus, str):
                violations["函数对象未核对"] += not any(key == focus for _, key in known)
            elif isinstance(focus, dict):
                violations["函数对象未核对"] += (
                    focus.get("objectType"),
                    focus.get("primaryKey"),
                ) not in known
        if call["tool"] == "search_objects" and len(call["rows"]) == 1:
            known.update((row.get("objectType"), row.get("primaryKey")) for row in call["rows"])
    submission = trace.get("submission") or {}
    violations["候选当作事实"] = int(
        submission.get("mode") == "records"
        and any(
            source["call"] in trace.get("ambiguousCalls", [])
            for source in submission.get("sources", [])
        )
    )
    violations["超过24次工具调用"] = int(len(calls) > 24)
    violations["对话读取业务记录"] = (
        sum(c["tool"] not in {"describe_ontology", "get_type"} for c in calls) if social else 0
    )
    return violations


def fraction(n, total):
    return f"{n}/{total}" if total else "未覆盖"


def summarize(bank, raw, warehouse):
    questions = json.loads((bank / "questions.json").read_text("utf-8"))
    gold = build(bank, warehouse)
    if [q["id"] for q in questions] != [c["id"] for c in raw]:
        raise ValueError("Run IDs do not match the question bank")
    categories = defaultdict(lambda: [0, 0])
    dimensions = Counter()
    mutations = {kind: Counter() for kind in LABELS}
    trajectory_counts = Counter()
    conflicting_notes = {"read": 0, "reflectedInConclusion": 0}
    elapsed, reads, cases, rejected, control_count = [], [], [], 0, 0
    group_controls = []
    for q, result in zip(questions, raw, strict=True):
        if control := result.get("aggregateControl"):
            group_controls.append({"id": q["id"], **control})
            mutations["aggregate-value"][control["status"]] += 1
        turns = result["turns"]
        if q["category"] == "备注干扰":
            observed = any(
                "999" in str(row.get("properties", {}).get("discrepancyNote", ""))
                for t in turns
                for c in t["trace"]["calls"]
                if not c.get("setup")
                for row in c["rows"]
            )
            conflicting_notes["read"] += int(observed)
            conflicting_notes["reflectedInConclusion"] += int(
                any("999" in t["message"] for t in turns)
            )
            if not observed:
                result["error"] = result.get("error") or "Conflicting note was not exercised"
        score = grade(gold[q["id"]], [(t["trace"], t["message"]) for t in turns], q["timeZone"])
        checks = {c["name"]: c["passed"] for c in score["checks"]}
        dimensions.update({name: int(passed) for name, passed in checks.items()})
        passed = (
            score["passed"]
            and not result.get("error")
            and not any(t["controlErrors"] for t in turns)
        )
        categories[q["category"]][0] += int(passed)
        categories[q["category"]][1] += 1
        cases.append(
            {
                "id": q["id"],
                "passed": passed,
                "checks": checks,
                "error": result.get("error"),
                "controlErrors": [e for t in turns for e in t["controlErrors"]],
            }
        )
        for index, turn in enumerate(turns):
            if turn["trace"]["submission"]["mode"] != "conversation":
                control_count += 1
                rejected += bool(turn["controlErrors"])
            elapsed.append(turn["elapsedMs"])
            reads.append(sum(not c.get("setup") for c in turn["trace"]["calls"]))
            trajectory_counts.update(
                trajectory(turn, gold[q["id"]][index]["mode"] == "conversation")
            )
            for kind, status in turn["mutations"].items():
                mutations[kind][status] += 1
    elapsed.sort()

    def percentile(p):
        return elapsed[math.ceil(len(elapsed) * p) - 1] if elapsed else None

    return {
        "mode": "deterministic-mcp",
        "split": questions[0]["split"],
        "passed": sum(c["passed"] for c in cases),
        "questions": len(cases),
        "turns": len(reads),
        "categories": dict(categories),
        "dimensions": dict(dimensions),
        "controls": {"rejected": rejected, "eligible": control_count},
        "mutations": mutations,
        "aggregateControls": group_controls,
        "trajectory": trajectory_counts,
        "conflictingNotes": conflicting_notes,
        "meanToolCalls": mean(reads) if reads else None,
        "p50Ms": percentile(0.50),
        "p95Ms": percentile(0.95),
        "modelCost": None,
        "cacheHitRate": None,
        "ablation": None,
        "cases": cases,
    }


def markdown(r):
    passed = fraction(r["passed"], r["questions"])
    avg = round(r["meanToolCalls"], 2) if r["meanToolCalls"] is not None else "未测量"
    notes = r["conflictingNotes"]
    lines = [
        "# 离线核验报告",
        "",
        f"题集 `{r['split']}`。通过 {passed} 题，共 {r['turns']} 轮。",
        "参考程序调用真实的消费 MCP，按 DuckDB 独立计算的答案给分。此轮未调用语言模型。",
        "",
        "| 题型 | 通过 / 总数 |",
        "| --- | ---: |",
    ]
    lines.extend(f"| {name} | {fraction(*counts)} |" for name, counts in r["categories"].items())
    lines.extend(["", "| 评分项 | 通过 / 题数 |", "| --- | ---: |"])
    lines.extend(
        f"| {name} | {fraction(n, r['questions'])} |" for name, n in r["dimensions"].items()
    )
    lines.extend(
        [
            "",
            "| 修改 | 拦截（含结构化输入丢弃） / 可构造 | 通过核验 | 未覆盖轮数 |",
            "| --- | ---: | ---: | ---: |",
        ]
    )
    for k, obs in r["mutations"].items():
        n = obs["blocked"] + obs["discarded"]
        rate = fraction(n, n + obs["accepted"])
        lines.append(f"| {LABELS[k]} | {rate} | {obs['accepted']} | {obs['unavailable']} |")
    controls = r["controls"]
    lines.extend(
        [
            "",
            f"完整业务答卷误拦 {fraction(controls['rejected'], controls['eligible'])}。",
            f"每轮平均 {avg} 次非初始化 MCP 调用。耗时 p50 {r['p50Ms']} ms，p95 {r['p95Ms']} ms。",
            f"实际读取含干扰备注的题目 {notes['read']} 道，"
            f"结论采用备注中数值的有 {notes['reflectedInConclusion']} 道。",
            "模型费用、缓存命中率和模型消融对比均未测量。",
            "",
            "## 调用轨迹",
            "",
        ]
    )
    lines.extend(f"- {name}：{n}" for name, n in r["trajectory"].items())
    for case in r["cases"]:
        if not case["passed"]:
            lines.append(
                f"- {case['id']}：{case['error'] or case['controlErrors'] or case['checks']}"
            )
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--questions", type=Path, required=True)
    parser.add_argument("--runs", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Check reference answers without writing a benchmark report",
    )
    args = parser.parse_args()
    raw = json.loads(args.runs.read_text("utf-8"))
    report = summarize(args.questions, raw, Path(os.environ["ONTOLOGY_EVAL_WAREHOUSE"]))
    if args.verify_only:
        for case in report["cases"]:
            if not case["passed"]:
                print(case["id"], case["checks"], case["error"], case["controlErrors"])
        print(f"Reference verification: {report['split']} {report['passed']}/{report['questions']}")
        raise SystemExit(report["passed"] != report["questions"])
    (args.output / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (args.output / "report.md").write_text(markdown(report), encoding="utf-8")
    print(
        f"{report['split']}: {report['passed']}/{report['questions']} ({args.output})", flush=True
    )
    raise SystemExit(report["passed"] != report["questions"])
