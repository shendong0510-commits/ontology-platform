"""按每组十页计算阅读组数。"""

from decimal import ROUND_CEILING, Decimal


def run(inputs: dict[str, str]) -> int:
    return int((Decimal(inputs["pagesRead"]) / 10).to_integral_value(rounding=ROUND_CEILING))
