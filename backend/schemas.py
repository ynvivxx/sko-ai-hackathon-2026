"""
schemas.py — Typed validation models for manual and imported events.
"""

from datetime import datetime
import math
from typing import Any, Literal
from pydantic import BaseModel, Field, field_validator, model_validator


def _validate_iso_date(v: Any) -> str:
    if v is None:
        raise ValueError("Дата обязательна")
    s = str(v).strip()
    if not s:
        raise ValueError("Дата не может быть пустой")
    for fmt in ("%Y-%m-%d", "%d.%m.%Y", "%d/%m/%Y"):
        try:
            return datetime.strptime(s, fmt).strftime("%Y-%m-%d")
        except ValueError:
            pass
    raise ValueError(f"Некорректный формат даты: {s}. Ожидается YYYY-MM-DD")


def _validate_finite_float(v: Any, min_val: float = 0.0, max_val: float | None = None) -> float:
    if v is None:
        raise ValueError("Числовое значение обязательно")
    try:
        val = float(v)
    except (TypeError, ValueError):
        raise ValueError(f"Ожидалось число, получено: {v}")
    if not math.isfinite(val):
        raise ValueError("Значение должно быть конечным числом")
    if val < min_val:
        raise ValueError(f"Значение {val} не может быть меньше {min_val}")
    if max_val is not None and val > max_val:
        raise ValueError(f"Значение {val} превышает допустимый максимум {max_val}")
    return val


def _clean_non_empty_str(v: Any, field_name: str) -> str:
    if v is None:
        raise ValueError(f"Поле '{field_name}' обязательно")
    s = str(v).strip()
    if not s:
        raise ValueError(f"Поле '{field_name}' не может быть пустым или состоять только из пробелов")
    return s


class InseminationEventData(BaseModel):
    bull: str = Field(..., description="Код или кличка быка-производителя")
    semen_type: str | None = None
    technician: str | None = None
    detection_method: str | None = None
    pregnancy_check_date: str | None = None
    pregnancy_result: str | None = None

    @field_validator("bull", mode="before")
    @classmethod
    def check_bull(cls, v):
        return _clean_non_empty_str(v, "bull")

    @field_validator("pregnancy_check_date", mode="before")
    @classmethod
    def check_date(cls, v):
        return _validate_iso_date(v) if v else None


class CalvingEventData(BaseModel):
    lactation_number: int | None = Field(None, ge=1, le=20)
    calving_ease: str | None = None
    calf_sex: str | None = None
    calf_weight_kg: float | None = None
    calf_inventory_number: str | None = None
    note: str | None = None

    @field_validator("calf_weight_kg", mode="before")
    @classmethod
    def check_weight(cls, v):
        return _validate_finite_float(v, min_val=5.0, max_val=150.0) if v is not None else None


class MilkTestEventData(BaseModel):
    milk_kg: float
    fat_percent: float | None = None
    protein_percent: float | None = None
    scc: float | None = None
    dim: int | None = None

    @field_validator("milk_kg", mode="before")
    @classmethod
    def check_milk(cls, v):
        return _validate_finite_float(v, min_val=0.0, max_val=120.0)

    @field_validator("fat_percent", mode="before")
    @classmethod
    def check_fat(cls, v):
        return _validate_finite_float(v, min_val=0.0, max_val=20.0) if v is not None else None

    @field_validator("protein_percent", mode="before")
    @classmethod
    def check_protein(cls, v):
        return _validate_finite_float(v, min_val=0.0, max_val=20.0) if v is not None else None

    @field_validator("scc", mode="before")
    @classmethod
    def check_scc(cls, v):
        return _validate_finite_float(v, min_val=0.0, max_val=20000.0) if v is not None else None

    @field_validator("dim", mode="before")
    @classmethod
    def check_dim(cls, v):
        if v is None:
            return None
        val = int(v)
        if val < 0 or val > 1500:
            raise ValueError(f"DIM {val} вне диапазона 0..1500")
        return val


class TreatmentEventData(BaseModel):
    diagnosis: str = Field(..., description="Диагноз")
    drug: str | None = None
    dose: str | None = None
    route: str | None = None
    duration_days: int | None = None
    milk_withhold_days: float | None = None
    veterinarian: str | None = None
    last_administration_at: datetime | None = None
    treatment_completed: bool | None = None
    milk_restriction_until: datetime | None = None
    withdrawal_note: str | None = None

    @field_validator('last_administration_at', 'milk_restriction_until', mode='before')
    @classmethod
    def check_aware_timestamp(cls, value):
        if value is None:
            return None
        if not isinstance(value, (str, datetime)):
            raise ValueError('Укажите дату и время ISO 8601 с часовым поясом')
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00')) if isinstance(value, str) else value
        except ValueError as exc:
            raise ValueError('Укажите дату и время ISO 8601 с часовым поясом') from exc
        if parsed.tzinfo is None or parsed.utcoffset() is None:
            raise ValueError('Часовой пояс обязателен; для фермы используйте +05:00')
        return parsed

    @model_validator(mode='after')
    def check_withdrawal_confirmation(self):
        if self.last_administration_at is not None or self.milk_restriction_until is not None or self.treatment_completed is not None:
            if not self.withdrawal_note or not self.withdrawal_note.strip():
                raise ValueError('Укажите основание сведений об ограничении по молоку')
        if self.treatment_completed is True and self.last_administration_at is None and self.milk_restriction_until is None:
            raise ValueError('Для завершённого лечения укажите фактическое последнее введение или подтверждённый срок ограничения')
        return self

    @field_validator("diagnosis", mode="before")
    @classmethod
    def check_diag(cls, v):
        return _clean_non_empty_str(v, "diagnosis")

    @field_validator("milk_withhold_days", mode="before")
    @classmethod
    def check_withhold(cls, v):
        return _validate_finite_float(v, min_val=0.0, max_val=365.0) if v is not None else None


class VetActivityEventData(BaseModel):
    activity: str = Field(..., description="Наименование ветмероприятия")
    drug_or_method: str | None = None
    series: str | None = None
    result: str | None = None

    @field_validator("activity", mode="before")
    @classmethod
    def check_act(cls, v):
        return _clean_non_empty_str(v, "activity")


class MovementEventData(BaseModel):
    to_group: str = Field(..., description="Группа назначения (Куда)")
    from_group: str | None = None
    reason: str | None = None

    @field_validator("to_group", mode="before")
    @classmethod
    def check_to_group(cls, v):
        return _clean_non_empty_str(v, "to_group")


class ExitEventData(BaseModel):
    exit_type: str = Field(..., description="Вид выбытия (продажа, убой, падеж)")
    reason: str | None = None
    live_weight_kg: float | None = None
    act_number: str | None = None

    @field_validator("exit_type", mode="before")
    @classmethod
    def check_exit_type(cls, v):
        return _clean_non_empty_str(v, "exit_type")

    @field_validator("live_weight_kg", mode="before")
    @classmethod
    def check_weight(cls, v):
        return _validate_finite_float(v, min_val=10.0, max_val=1500.0) if v is not None else None


# Event Type Map
EVENT_TYPE_VALIDATORS = {
    "insemination": InseminationEventData,
    "calving": CalvingEventData,
    "milk_test": MilkTestEventData,
    "treatment": TreatmentEventData,
    "vet_activity": VetActivityEventData,
    "movement": MovementEventData,
    "exit": ExitEventData,
}


def validate_event_data(event_type: str, data: dict) -> dict:
    """Validate event data against type-specific schema and return cleaned dict."""
    validator = EVENT_TYPE_VALIDATORS.get(event_type)
    if not validator:
        raise ValueError(f"Неизвестный тип события: {event_type}")

    # Map possible alternative Russian field names to model fields
    normalized = dict(data)
    if event_type == "insemination":
        if "Бык" in normalized and "bull" not in normalized:
            normalized["bull"] = normalized["Бык"]
        if "Семя с заданным полом" in normalized and "semen_type" not in normalized:
            normalized["semen_type"] = normalized["Семя с заданным полом"]
    elif event_type == "movement":
        if "Куда" in normalized and "to_group" not in normalized:
            normalized["to_group"] = normalized["Куда"]
        if "Откуда" in normalized and "from_group" not in normalized:
            normalized["from_group"] = normalized["Откуда"]
    elif event_type == "treatment":
        if "Диагноз" in normalized and "diagnosis" not in normalized:
            normalized["diagnosis"] = normalized["Диагноз"]
        if "Препарат" in normalized and "drug" not in normalized:
            normalized["drug"] = normalized["Препарат"]
    elif event_type == "vet_activity":
        if "Мероприятие" in normalized and "activity" not in normalized:
            normalized["activity"] = normalized["Мероприятие"]
    elif event_type == "exit":
        if "Вид выбытия" in normalized and "exit_type" not in normalized:
            normalized["exit_type"] = normalized["Вид выбытия"]
        if "Причина" in normalized and "reason" not in normalized:
            normalized["reason"] = normalized["Причина"]
    elif event_type == "milk_test":
        if "Milk (kg)" in normalized and "milk_kg" not in normalized:
            normalized["milk_kg"] = normalized["Milk (kg)"]
        if "Fat (%)" in normalized and "fat_percent" not in normalized:
            normalized["fat_percent"] = normalized["Fat (%)"]
        if "Protein (%)" in normalized and "protein_percent" not in normalized:
            normalized["protein_percent"] = normalized["Protein (%)"]
        if "SCC (x1000/ml)" in normalized and "scc" not in normalized:
            normalized["scc"] = normalized["SCC (x1000/ml)"]
        if "DIM" in normalized and "dim" not in normalized:
            normalized["dim"] = normalized["DIM"]

    model = validator.model_validate(normalized)
    return model.model_dump(exclude_none=True, mode='json')
