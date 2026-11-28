"""Rules for newly entered facts. Imported source records are never rewritten."""
from farm_time import cutoff_date
from importer import normalize_date, classify_status
from passport_fields import corrected_snapshot
from datetime import datetime, timedelta
from farm_time import FARM_TIMEZONE
from milk_restrictions import parse_recorded_time
from animal_domain import sex_category


class EventRuleError(ValueError):
    def __init__(self, status, code, message, details=None):
        super().__init__(message)
        self.status, self.code, self.details = status, code, details


def validate_treatment_timing(data, event_date):
    last = parse_recorded_time(data.get('last_administration_at'))
    end = parse_recorded_time(data.get('milk_restriction_until'))
    if last:
        if last > datetime.now(FARM_TIMEZONE):
            raise EventRuleError(422,'FUTURE_ADMINISTRATION','Фактическое введение препарата не может быть в будущем')
        if last.astimezone(FARM_TIMEZONE).date().isoformat() < event_date:
            raise EventRuleError(422,'ADMINISTRATION_BEFORE_TREATMENT','Последнее введение не может быть раньше даты записи лечения')
    if end:
        if end.astimezone(FARM_TIMEZONE).date().isoformat() < event_date or (last and end < last):
            raise EventRuleError(422,'INVALID_WITHDRAWAL_END','Окончание ограничения не может быть раньше лечения или последнего введения')
        period = data.get('milk_withhold_days')
        if last is not None and period is not None and end < last + timedelta(days=period):
            raise EventRuleError(422,'CONFLICTING_WITHDRAWAL_END','Указанный срок раньше окончания записанного периода ожидания от последнего введения')


def validate_manual_fact(db, import_id, animal_id, raw_date, event_type, exclude_event_id=None):
    day, _, status = normalize_date(raw_date)
    if status != 'normalized' or not day:
        raise EventRuleError(422, 'INVALID_DATE', 'Укажите действительную дату события; пустая дата недопустима')
    if day > cutoff_date():
        raise EventRuleError(422, 'FUTURE_EVENT_DATE', 'Дата состоявшегося события не может быть в будущем (UTC+5)')
    row = db.execute('SELECT * FROM animal_snapshots WHERE import_id=? AND animal_id=?', (import_id, animal_id)).fetchone()
    if row is None:
        raise EventRuleError(409, 'ANIMAL_NOT_IN_IMPORT', 'Животное отсутствует в выбранном реестре; проверьте его идентификатор')
    snapshot = corrected_snapshot(db, animal_id, row)
    if sex_category(snapshot.get('sex')) == 'male' and event_type in {'milk_test','calving','insemination'}:
        raise EventRuleError(422,'EVENT_NOT_APPLICABLE','Это событие относится к самке. Проверьте пол или выбранное животное; исходная история сохраняется')
    birth, _, birth_status = normalize_date(snapshot.get('birth_date'))
    if birth_status == 'normalized' and birth and day < birth:
        raise EventRuleError(422, 'EVENT_BEFORE_BIRTH', 'Событие датировано раньше указанной даты рождения', {'birthDate':birth})
    exits = db.execute("""SELECT event_date FROM events WHERE animal_id=? AND type='exit'
        AND resolution_status='resolved' AND record_status='active' AND event_date IS NOT NULL AND event_date!=''
        AND (import_id=? OR source='manual') AND (? IS NULL OR id!=?) ORDER BY event_date""",
        (animal_id, import_id, exclude_event_id, exclude_event_id)).fetchall()
    earlier_exit = next((r[0] for r in exits if r[0] < day), None)
    if earlier_exit:
        raise EventRuleError(409, 'EVENT_AFTER_EXIT', 'Дата события позже подтверждённого выбытия. Проверьте дату события или исправьте ошибочную запись выбытия', {'exitDate':earlier_exit})
    warnings = []
    if not exits and classify_status(snapshot.get('status')) == 'exited':
        warnings.append({'code':'EXIT_DATE_UNKNOWN','message':'В реестре животное выбыло, но подтверждённая дата выбытия отсутствует; порядок событий проверить нельзя'})
    if event_type == 'exit':
        later = db.execute("""SELECT COUNT(*) FROM events WHERE animal_id=? AND record_status='active'
            AND resolution_status='resolved' AND (import_id=? OR source='manual') AND event_date>?
            AND (? IS NULL OR id!=?)""", (animal_id,import_id,day,exclude_event_id,exclude_event_id)).fetchone()[0]
        if later:
            warnings.append({'code':'EXISTING_EVENTS_AFTER_EXIT','count':later,'message':'Уже существуют события после этой даты выбытия; проверьте хронологию'})
    return day, warnings
