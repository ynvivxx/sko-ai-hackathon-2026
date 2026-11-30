"""Daily facts for the operator's treatment and milk restriction chart."""

from collections import defaultdict
from datetime import date, datetime, time, timedelta

from farm_time import FARM_TIMEZONE
from milk_restrictions import parse_recorded_time, treatment_restriction


def _date_of(event):
    try:
        return date.fromisoformat(event['event_date'])
    except (TypeError, ValueError):
        return None


def _restricted_days(event, event_day, start, end):
    first = max(start.date(), event_day)
    at = datetime.combine(first, time.min, FARM_TIMEZONE)
    restriction = treatment_restriction(event, at)
    if restriction['status'] != 'restricted':
        return
    until = parse_recorded_time(restriction['until'])
    for offset in range((end.date() - first).days + 1):
        day = first + timedelta(days=offset)
        reference = datetime.combine(day, time.min, FARM_TIMEZONE)
        if until is not None:
            if reference >= until:
                break
        elif offset and treatment_restriction(event, reference)['status'] != 'restricted':
            break
        yield day, reference, restriction


def health_trend(animals, events, start, end, metric=None, selected_day=None, limit=20, offset=0):
    registry = {a['id']: a for a in animals}
    days = [start.date() + timedelta(days=i) for i in range((end.date() - start.date()).days + 1)]
    treatments = {day: set() for day in days}
    restrictions = {day: set() for day in days}
    active_at_cutoff = set()
    details = defaultdict(list)
    review = set()
    scope_start, scope_end = selected_day or days[0], selected_day or days[-1]

    for event in events:
        animal_id, event_day = event['animal_id'], _date_of(event)
        if animal_id not in registry or event_day is None or event_day > days[-1]:
            continue
        in_scope = scope_start <= event_day <= scope_end
        if event_day in treatments:
            treatments[event_day].add(animal_id)
        if in_scope and metric:
            fact = treatment_restriction(event, end)
            if fact['status'] == 'needs_review':
                review.add(animal_id)
            if metric == 'treatments':
                details[animal_id].append(fact)
        if not registry[animal_id]['milkEligible']:
            continue
        evidence = None
        for day, at, restriction in _restricted_days(event, event_day, start, end):
            restrictions[day].add(animal_id)
            if day == days[-1] and registry[animal_id]['currentlyInScope'] and treatment_restriction(event, end)['status'] == 'restricted':
                active_at_cutoff.add(animal_id)
            if metric == 'restrictions' and scope_start <= day <= scope_end:
                evidence = {**restriction, 'restrictionAt': at.isoformat()}
        if evidence:
            details[animal_id].append(evidence)

    result = {
        'points': [{'date': day.isoformat(), 'treatments': len(treatments[day]), 'restrictions': len(restrictions[day])}
                   for day in days],
        'totals': {'treatments': len(set().union(*treatments.values())),
                   'restrictions': len(set().union(*restrictions.values()))},
        'activeAtCutoff': len(active_at_cutoff),
    }
    if metric:
        reasons = defaultdict(set)
        if metric == 'restrictions':
            for animal_id, facts in details.items():
                for fact in facts:
                    code = fact.get('calculationMethod') or fact['reason']
                    reasons[code].add(animal_id)
        visible_ids = [animal_id for animal_id in registry if animal_id in details]
        result['details'] = {
            'from': scope_start.isoformat(), 'to': scope_end.isoformat(),
            'total': len(visible_ids), 'offset': offset, 'limit': limit,
            'items': [{'animal': registry[animal_id], 'records': details[animal_id]}
                      for animal_id in visible_ids[offset:offset + limit]],
            'reasons': [{'code': code, 'count': len(ids)}
                        for code, ids in sorted(reasons.items(), key=lambda item: (-len(item[1]), item[0]))],
            'needsReview': len(review),
        }
    return result
