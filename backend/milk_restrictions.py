"""Recorded withdrawal restrictions; never a certification of milk safety.

No drug-name inference, no prescription generation and no first-day+course
calculation. Legacy uncertainty stays visible until reliable facts exist.
"""
from datetime import date, datetime, time, timedelta
import json

from farm_time import FARM_TIMEZONE
from numeric_metrics import normalize_number

STATUSES = ('restricted', 'needs_review', 'no_recorded_restriction')


def reference_time(value=None):
    if value is None:
        return datetime.now(FARM_TIMEZONE)
    if not isinstance(value, str):
        raise ValueError('at должен быть строкой ISO 8601 с часовым поясом')
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError('at должен содержать время и часовой пояс, например 2026-11-28T12:00:00+05:00')
    return parsed.astimezone(FARM_TIMEZONE)


def restriction_period(date_from, date_to, *, now=None):
    if date_from is None or date_to is None:
        raise ValueError('Expected both calendar dates')
    start, end = date.fromisoformat(date_from), date.fromisoformat(date_to)
    current = now if now is not None else reference_time()
    if start.isoformat() != date_from or end.isoformat() != date_to or not start <= end <= current.date():
        raise ValueError('Invalid calendar period')
    return datetime.combine(start, time.min, FARM_TIMEZONE), min(datetime.combine(end, time.max, FARM_TIMEZONE), current)


def parse_recorded_time(value):
    if not isinstance(value, str):
        return None
    try:
        return reference_time(value)
    except (TypeError, ValueError, OverflowError):
        return None


def waiting_days(data):
    for field in ('milk_withhold_days', 'Ожидание по молоку, дн.'):
        if field not in data:
            continue
        normalized = data.get('normalizedNumbers', {})
        raw = normalized[field] if field in normalized else data[field]
        value, _, status = normalize_number(raw)
        return value if status == 'normalized' and value >= 0 else None
    return None


def treatment_restriction(event, at):
    data = json.loads(event['data_json'] or '{}')
    period = waiting_days(data)
    last = parse_recorded_time(data.get('last_administration_at'))
    explicit_end = parse_recorded_time(data.get('milk_restriction_until'))
    completed = data.get('treatment_completed')
    basis = data.get('withdrawal_note')
    result = {
        'eventId':event['id'], 'eventVersion':event['version'], 'date':event['event_date'],
        'drug':data.get('drug') or data.get('Препарат'),
        'diagnosis':data.get('diagnosis') or data.get('Диагноз'),
        'waitingDays':period, 'lastAdministrationAt':last.isoformat() if last else None,
        'treatmentCompleted':completed, 'until':None, 'basis':basis,
        'source':{'kind':event['source'], 'sheet':event['source_sheet'], 'row':event['source_row'], 'sourceRowId':event['source_row_id']},
        'recordedBy':event['created_by'], 'confirmedBy':event['updated_by'] or event['created_by'],
        'status':'needs_review', 'reason':'LAST_ADMINISTRATION_UNKNOWN',
    }
    review = event.get('_milk_review') if isinstance(event, dict) else None
    result['review'] = review
    result['reviewVersion'] = event.get('_milk_review_version',0) if isinstance(event,dict) else 0
    if review:
        result['confirmedBy'] = review['reviewedBy']
    if not event['event_date']:
        result['reason'] = 'TREATMENT_DATE_UNKNOWN'
        return result
    if event['source'] != 'manual' and not review:
        result['reason'] = 'LEGACY_TREATMENT_REQUIRES_REVIEW'
        return result
    # Explicit confirmation is required; neither elapsed time since a journal
    # entry nor a prescribed course proves actual completion.
    if not isinstance(basis, str) or not basis.strip():
        result['reason'] = 'WITHDRAWAL_NOT_CONFIRMED'
        return result
    if completed is not True:
        if (period is not None and period > 0 and completed is False) or (explicit_end and at < explicit_end):
            result.update(status='restricted', reason='TREATMENT_ONGOING', until=None)
        else:
            result['reason'] = 'COMPLETION_NOT_CONFIRMED'
        return result
    if explicit_end is not None:
        end, method = explicit_end, 'veterinarian_recorded_end'
    elif last is not None and period is not None:
        try:
            end = last + timedelta(days=period)
        except OverflowError:
            result['reason'] = 'INVALID_WAITING_PERIOD'
            return result
        method = 'confirmed_last_administration_plus_recorded_period'
    else:
        result['reason'] = 'WAITING_PERIOD_UNKNOWN' if period is None else 'LAST_ADMINISTRATION_UNKNOWN'
        return result
    result.update(until=end.isoformat(), calculationMethod=method,
        status='restricted' if at < end else 'no_recorded_restriction',
        reason='WITHDRAWAL_PERIOD_ACTIVE' if at < end else 'RECORDED_PERIOD_ENDED')
    return result


def animal_restrictions(events, at):
    treatments = [treatment_restriction(event,at) for event in events]
    restricted = [t for t in treatments if t['status']=='restricted']
    unknown = [t for t in treatments if t['status']=='needs_review']
    status = 'restricted' if restricted else 'needs_review' if unknown else 'no_recorded_restriction'
    finite = [t['until'] for t in restricted if t['until']]
    # An open-ended restriction prevents a finite aggregate clearance time.
    until = max(finite) if restricted and len(finite)==len(restricted) else None
    return {'status':status,'until':until,'hasUncertainty':bool(unknown),
            'treatments':treatments,'treatmentCount':len(treatments)}


def animal_restrictions_in_period(events, start, end):
    """Find confirmed overlaps and dated treatments that need clarification."""
    matches = []
    needs_review = False
    for event in events:
        try:
            event_day = date.fromisoformat(event['event_date'])
        except (TypeError, ValueError):
            continue
        at = max(start, datetime.combine(event_day, time.min, FARM_TIMEZONE))
        if at > end:
            continue
        treatment = treatment_restriction(event, at)
        if treatment['status'] == 'restricted':
            matches.append(at)
        if not needs_review and start.date() <= event_day and treatment_restriction(event, end)['status'] == 'needs_review':
            needs_review = True
    if not matches:
        return {**animal_restrictions(events, end), 'restrictionAt': end.isoformat()} if needs_review else None
    # The link and displayed end describe the same animal snapshot at an evidenced instant.
    at = max(matches)
    visible = [event for event in events if not event['event_date'] or event['event_date'] <= at.date().isoformat()]
    return {**animal_restrictions(visible, at), 'restrictionAt': at.isoformat()}
