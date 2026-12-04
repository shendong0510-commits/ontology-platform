"""按问题中出现的目录词给已裁剪的对象类型排序。"""

import re
import unicodedata
from collections import defaultdict
from typing import Any


def normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold().strip()


def rank_types(
    types: list[dict[str, Any]], documents: list[dict[str, Any]], question: str
) -> list[dict[str, Any]]:
    text = normalize(question)
    relations: dict[str, list[str]] = defaultdict(list)
    for link in documents:
        if link["kind"] == "linkType":
            for endpoint, direction in (("source", "sourceToTarget"), ("target", "targetToSource")):
                side = link[direction]
                relations[link[endpoint]].extend(
                    [link["apiName"], link["displayName"], side["apiName"], side["displayName"]]
                )

    def match(terms: list[str]) -> int:
        values = {normalize(term) for term in terms}
        return max((len(term) for term in values if len(term) >= 2 and term in text), default=0)

    words = set(re.findall(r"[a-z0-9_]{3,}", text))
    for phrase in re.findall(r"[\u3400-\u9fff]{3,}", text):
        words.update(phrase[i : i + 3] for i in range(len(phrase) - 2))

    def score(doc: dict[str, Any]) -> tuple[int, int, int]:
        identity = match([doc["apiName"], doc["displayName"], *doc["aliases"]])
        fields = [
            v for p in doc["properties"] for v in [p["apiName"], p["displayName"], *p["aliases"]]
        ]
        detail = match(fields + relations[doc["apiName"]])
        description = normalize(doc["description"])
        return identity, detail, sum(word in description for word in words)

    ranked = [(score(doc), doc) for doc in types if doc["kind"] == "objectType"]
    return [
        doc
        for weight, doc in sorted(
            ranked, key=lambda item: (tuple(-v for v in item[0]), item[1]["apiName"])
        )
        if any(weight)
    ]
