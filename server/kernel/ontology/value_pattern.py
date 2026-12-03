"""对声明式值类型模式执行有界整值匹配。"""

import re
from dataclasses import dataclass

_REPEAT = re.compile(r"\{([0-9]{1,4})(?:,([0-9]{0,4}))?\}")
_MAX_REPEAT = 1000
_ESCAPES = r"dDsSwW\.^$*+?{}[]()|-"


@dataclass(frozen=True)
class Atom:
    matcher: re.Pattern[str]
    minimum: int
    maximum: int | None


@dataclass(frozen=True)
class ValuePattern:
    atoms: tuple[Atom, ...]
    minimum: int
    maximum: int | None

    def matches(self, value: str) -> bool:
        length = len(value)
        if length < self.minimum or (self.maximum is not None and length > self.maximum):
            return False
        reachable = [True, *[False] * length]
        for atom in self.atoms:
            # Prefix counts check whether any reachable start falls in the run
            # of characters accepted by this atom. No backtracking is needed.
            prefix = [0]
            for possible in reachable:
                prefix.append(prefix[-1] + possible)
            next_positions = []
            run = 0
            for end in range(length + 1):
                if end:
                    run = run + 1 if atom.matcher.fullmatch(value[end - 1]) else 0
                earliest = end - min(run, atom.maximum) if atom.maximum is not None else end - run
                latest = end - atom.minimum
                next_positions.append(latest >= earliest and prefix[latest + 1] > prefix[earliest])
            reachable = next_positions
            if not any(reachable):
                return False
        return reachable[length]


def _escaped_end(pattern: str, start: int) -> int:
    if start + 1 == len(pattern) or pattern[start + 1] not in _ESCAPES:
        raise ValueError("值类型正则使用了未支持的转义")
    return start + 2


def _atom_end(pattern: str, start: int) -> int:
    char = pattern[start]
    if char == "\\":
        return _escaped_end(pattern, start)
    if char == "[":
        end = start + 1
        while end < len(pattern) and pattern[end] != "]":
            if pattern[end] == "[":
                raise ValueError("值类型正则的字符类不能嵌套")
            end = _escaped_end(pattern, end) if pattern[end] == "\\" else end + 1
        if end == len(pattern):
            raise ValueError("值类型正则的字符类没有闭合")
        return end + 1
    if char in "^$*+?{}]()|":
        raise ValueError("值类型正则仅支持字符、字符类、锚点和重复")
    return start + 1


def _repetition(pattern: str, start: int) -> tuple[int, int | None, int]:
    simple: dict[str, tuple[int, int | None]] = {"?": (0, 1), "*": (0, None), "+": (1, None)}
    char = pattern[start : start + 1]
    if char in simple:
        minimum, maximum = simple[char]
        return minimum, maximum, start + 1
    if char != "{":
        return 1, 1, start
    match = _REPEAT.match(pattern, start)
    if match is None:
        raise ValueError("值类型正则重复使用 {n}、{m,n} 或 {m,}")
    lower, upper = match.groups()
    minimum = int(lower)
    maximum = minimum if upper is None else int(upper) if upper else None
    if minimum > _MAX_REPEAT or (maximum is not None and not minimum <= maximum <= _MAX_REPEAT):
        raise ValueError("值类型正则重复范围无效")
    return minimum, maximum, match.end()


def compile_value_pattern(pattern: str) -> ValuePattern:
    if not pattern or len(pattern) > 256:
        raise ValueError("值类型正则需要 1 至 256 个字符")
    atoms = []
    index = int(pattern.startswith("^"))
    while index < len(pattern) and not (pattern[index] == "$" and index == len(pattern) - 1):
        end = _atom_end(pattern, index)
        try:
            matcher = re.compile(pattern[index:end])
        except re.error as exc:
            raise ValueError("值类型正则的字符类无效") from exc
        minimum, maximum, index = _repetition(pattern, end)
        atoms.append(Atom(matcher, minimum, maximum))
    if not atoms:
        raise ValueError("值类型正则需包含可匹配的字符")
    lengths = [atom.maximum for atom in atoms]
    maximum_length = (
        None if None in lengths else sum(length for length in lengths if length is not None)
    )
    return ValuePattern(tuple(atoms), sum(atom.minimum for atom in atoms), maximum_length)
