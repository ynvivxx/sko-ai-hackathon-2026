"""One server-side calendar for the farm: UTC+5."""
from datetime import date, datetime, timedelta, timezone

FARM_TIMEZONE = timezone(timedelta(hours=5))


def cutoff_date(as_of=None, *, now=None):
    if as_of is not None:
        parsed = date.fromisoformat(as_of)
        if parsed.isoformat() != as_of:
            raise ValueError('Expected YYYY-MM-DD')
        return as_of
    instant = now if now is not None else datetime.now(timezone.utc)
    if instant.tzinfo is None:
        raise ValueError('Clock must have timezone information')
    return instant.astimezone(FARM_TIMEZONE).date().isoformat()
