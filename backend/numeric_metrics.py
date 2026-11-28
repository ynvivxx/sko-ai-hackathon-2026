"""Typed Excel metrics kept alongside, never instead of, original cell values.

Only declared metric columns are parsed. Animal IDs, bull codes and doses such
as '10 мл' remain identifiers/text. Missing != zero; invalid != missing.
Bounds express units (non-negative quantities, 0..100 percent), not clinical
recommendations or guessed production thresholds.
"""
import math
import re
from typing import Any


def normalize_number(value: Any) -> tuple[float | None, str | None, str]:
    if value is None:
        return None, None, "missing"
    raw = str(value).strip()
    if not raw:
        return None, None, "missing"
    if isinstance(value, bool):
        return None, raw, "invalid"
    if not isinstance(value, (int, float)):
        # Spaces are permitted as thousands separators, not arbitrary digits
        # to concatenate ('24 3' must not silently become 243).
        if re.search(r"\s", raw):
            if not re.fullmatch(r"[+-]?\d{1,3}(?:[\s]\d{3})+(?:[.,]\d+)?", raw):
                return None, raw, "invalid"
        prepared = re.sub(r"\s", "", raw).replace(",", ".")
        if not re.fullmatch(r"[+-]?\d+(?:\.\d+)?", prepared):
            return None, raw, "invalid"
    else:
        prepared = value
    try:
        number = float(prepared)
    except (ValueError, TypeError, OverflowError):
        return None, raw, "invalid"
    if not math.isfinite(number):
        return None, raw, "invalid"
    return number, raw, "normalized"


# (minimum, maximum, integer). None means no invented upper threshold.
NUMERIC_COLUMNS = {
    "Контрольные дойки": {
        "Milk (kg)": (0, None, False),
        "Fat (%)": (0, 100, False),
        "Protein (%)": (0, 100, False),
        "SCC (x1000/ml)": (0, None, False),
        "DIM": (0, None, True),
    },
    "Отёлы": {
        "№ лактации": (1, None, True),
        "Вес телёнка, кг": (0, None, False),
    },
    "Ветжурнал": {
        "Курс, дн.": (0, None, True),
        "Ожидание по молоку, дн.": (0, None, False),
    },
    "Выбытие": {"Живой вес, кг": (0, None, False)},
}


def validate_numeric_metrics(sheet: str, values: dict) -> tuple[dict, list[dict]]:
    normalized = {}
    issues = []
    for field, (minimum, maximum, integer) in NUMERIC_COLUMNS.get(sheet, {}).items():
        if field not in values:
            continue
        value, raw, status = normalize_number(values[field])
        normalized[field] = None
        if status == "missing":
            continue
        reason = None
        if status == "invalid":
            reason, message = "not_finite_number", "Ожидается конечное число"
        elif value < minimum or (maximum is not None and value > maximum):
            reason = "out_of_range"
            message = f"Допустимое значение: от {minimum}" + (f" до {maximum}" if maximum is not None else " и выше")
        elif integer and not value.is_integer():
            reason, message = "not_integer", "Ожидается целое число"
        if reason:
            issues.append({"field": field, "rawValue": raw, "reason": reason,
                           "message": message, "minimum": minimum, "maximum": maximum,
                           "integer": integer})
        else:
            normalized[field] = int(value) if integer else value
    return normalized, issues
