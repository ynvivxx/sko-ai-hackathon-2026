"""Read-only grouping by recorded calvings; no invented total yield or calving."""
from bisect import bisect_right
from collections import Counter
from datetime import date
from statistics import mean
import json
from numeric_metrics import normalize_number


def metric(data, canonical, original, *, integer=False, minimum=0):
    key = canonical if canonical in data else original
    original_value = data.get(key)
    normalized = data.get('normalizedNumbers',{})
    raw = normalized.get(key,original_value)
    if key in normalized and raw is None and original_value is not None and str(original_value).strip():
        return None,'invalid'
    number, _, status = normalize_number(raw)
    if status != 'normalized' or number < minimum or (integer and not number.is_integer()):
        return None, 'missing' if status == 'missing' else 'invalid'
    return int(number) if integer else number, 'valid'


def event_day(event):
    try:
        return date.fromisoformat(event['event_date'])
    except (ValueError,TypeError):
        return None


def summarize(events, as_of):
    cutoff = date.fromisoformat(as_of)
    calvings, milk, undated_calvings = {}, [], []
    for raw in events:
        event = dict(raw)
        if event.get('record_status','active') != 'active' or event.get('resolution_status','resolved') != 'resolved':
            continue
        day = event_day(event)
        if day and day > cutoff:
            continue
        data = json.loads(event.get('data_json') or '{}')
        if event['type'] == 'calving':
            if day: calvings.setdefault(day,[]).append((event,data))
            else: undated_calvings.append(event)
        elif event['type'] == 'milk_test':
            milk.append((event,data,day))
    starts = sorted(calvings)
    periods = []
    for index,start in enumerate(starts):
        entries = calvings[start]
        parsed = [metric(data,'lactation_number','№ лактации',integer=True,minimum=1) for _,data in entries]
        numbers = {value for value,status in parsed if status == 'valid'}
        number = next(iter(numbers)) if len(numbers)==1 and all(status=='valid' for _,status in parsed) else None
        warnings = [] if number is not None else ['LACTATION_NUMBER_UNCONFIRMED']
        periods.append({'id':start.isoformat(),'number':number,'startDate':start.isoformat(),
            'nextCalvingDate':starts[index+1].isoformat() if index+1<len(starts) else None,
            'calvingEvents':[event for event,_ in entries],'warnings':warnings,'tests':[]})
    number_counts = Counter(p['number'] for p in periods if p['number'] is not None)
    for period in periods:
        if number_counts[period['number']] > 1:
            period['warnings'].append('REPEATED_LACTATION_NUMBER')
    date_counts = Counter(day for _,_,day in milk if day)
    unassigned = []
    for event,data,day in milk:
        amount,amount_status = metric(data,'milk_kg','Milk (kg)')
        dim,dim_status = metric(data,'dim','DIM',integer=True)
        item = {'event':event,'milkKg':amount,'metricStatus':amount_status,
            'recordedDim':dim,'calculatedDim':None,'reason':None}
        if day and date_counts[day]>1:
            item['metricStatus']='duplicate_date'
        index = bisect_right(starts,day)-1 if day else -1
        if not day: item['reason']='TEST_DATE_UNKNOWN'
        elif index<0: item['reason']='NO_RECORDED_CALVING'
        elif dim_status=='invalid': item['reason']='INVALID_DIM'
        else:
            item['calculatedDim']=(day-starts[index]).days
            if dim_status=='valid' and dim!=item['calculatedDim']:
                item['reason']='DIM_MISMATCH'
        if item['reason']:
            unassigned.append(item)
        else:
            item['associationMethod']='calving_interval_and_dim' if dim_status=='valid' else 'calving_interval'
            periods[index]['tests'].append(item)
    for period in periods:
        tests=period['tests']
        values=[item['milkKg'] for item in tests if item['metricStatus']=='valid']
        dates=sorted(item['event']['event_date'] for item in tests)
        period.update(testCount=len(tests),validMeasurementCount=len(values),
            averageMilkKg=round(mean(values),3) if values else None,
            maxMilkKg=max(values) if values else None,
            firstTestDate=dates[0] if dates else None,lastTestDate=dates[-1] if dates else None,
            excludedMetricCount=len(tests)-len(values))
        if any(item['metricStatus']=='duplicate_date' for item in tests):period['warnings'].append('DUPLICATE_TEST_DATE')
    def order(item):return (item['event']['event_date'] or '',item['event']['id'])
    for period in periods:period['tests'].sort(key=order,reverse=True)
    unassigned.sort(key=order,reverse=True)
    return {'periods':list(reversed(periods)),'unassigned':unassigned,
        'undatedCalvings':undated_calvings,'testCount':len(milk),
        'assignedCount':sum(p['testCount'] for p in periods),'unassignedCount':len(unassigned)}
