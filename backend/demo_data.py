"""Artificial, reproducible jury data. Never copies the enterprise workbook."""
import argparse
from datetime import date, datetime, timedelta, timezone
import json
import os
from pathlib import Path
import secrets
import uuid


def create_workbook(path, today):
    from openpyxl import Workbook
    from importer import SHEETS
    workbook=Workbook();workbook.remove(workbook.active)
    day=lambda days:(today-timedelta(days=days)).isoformat()
    tables={
        'Реестр':([
            'Инв. №','ИНЖ','Кличка','Пол','Порода','Дата рождения','Мать','Отец','Группа','Статус'],[
            ['1001','DEMO-KZ-001','Демо Зорька','корова','Демо-порода',day(1800),'1002.0','DEMO-BULL-01',None,'в стаде'],
            ['1002','DEMO-KZ-002','Демо Ночка','корова','Демо-порода',day(2800),None,'DEMO-BULL-01','Маточное стадо','в стаде'],
            ['2003','DEMO-KZ-003','Демо Бычок','бычок','Демо-порода',day(180),'1001.0','DEMO-BULL-01','Молодняк','в стаде'],
            ['3001','DEMO-KZ-004','Демо Альфа','корова',None,day(1600),None,None,'Проверка номера','в стаде'],
            ['3001','DEMO-KZ-005','Демо Бета','корова',None,day(1700),None,None,'Проверка номера','в стаде'],
            ['4001','DEMO-KZ-006','Демо Архив','корова',None,day(2000),None,None,'Архив','продана'],
        ]),
        'Осеменения':(['Дата','Инв. №','Бык'],[[day(340),'1001','DEMO-BULL-01']]),
        'Отёлы':(['Дата отёла','Инв. № коровы','№ лактации','Ход отёла'],[[day(450),'1001',1,'Демо: без осложнений'],[day(60),'1001',2,'Демо: без осложнений']]),
        'Контрольные дойки':(['Test date','Animal ID','Milk (kg)','Fat (%)','Protein (%)','SCC (x1000/ml)','DIM'],[
            [day(435),'1001',18,4,3.2,100,15],[day(405),'1001',22,4.1,3.3,110,45],
            [day(45),'1001',24,4,3.3,100,15],[day(15),'1001',26,4.2,3.4,95,45]]),
        'Ветжурнал':(['Дата','Животное','Диагноз','Препарат','Курс, дн.','Ожидание по молоку, дн.','Ветврач'],[
            [day(1),'1001','Демонстрационная запись лечения','Демо-препарат (не назначение)',1,5,'Демо ветврач']]),
        'Ветмероприятия':(['Дата','ИНЖ','Мероприятие','Препарат/метод'],[[day(90),'DEMO-KZ-001','Демонстрационная вакцинация','Демо-метод']]),
        'Перемещения':(['Дата','Инв. №','Откуда','Куда','Причина'],[
            [day(50),'1001','После отёла','Дойная группа','Демонстрационное перемещение'],
            [day(2),'3001','Группа А','Группа Б','Намеренно неоднозначная ссылка для проверки']]),
        'Выбытие':(['Дата','Инв. №','ИНЖ','Вид выбытия','Причина'],[[day(30),'4001','DEMO-KZ-006','продажа','Демонстрационная запись']]),
        'Быки':(['Код','Кличка','Порода'],[['DEMO-BULL-01','Демо Отец','Демо-порода']]),
    }
    for name in SHEETS:
        sheet=workbook.create_sheet(name);headers,rows=tables[name];sheet.append(headers)
        for row in rows:sheet.append(row)
    description=workbook.create_sheet('Описание');description.append(['Все записи вымышлены. Это не данные предприятия и не ветеринарное назначение.'])
    workbook.save(path);workbook.close()


def prepare(directory):
    directory=Path(directory).resolve();directory.mkdir(parents=True,exist_ok=True)
    database=directory/'demo.db';credentials_file=directory/'credentials.json';manifest_file=directory/'manifest.json'
    if manifest_file.exists() and (not database.exists() or not credentials_file.exists()):
        raise RuntimeError('Incomplete demo directory: restore demo.db and credentials.json, or use a fresh directory')
    # Set these before importing configuration modules; .env cannot redirect this demo.
    os.environ['BOVID_DB']=str(database);os.environ['BOVID_SEED_USERS']='0'
    import db
    from farm_time import cutoff_date
    from importer import import_workbook
    from passwords import hash_password, verify_password
    db.DB_PATH=database;db.init_db()
    if manifest_file.exists():
        manifest=json.loads(manifest_file.read_text(encoding='utf-8'))
    else:
        today=date.fromisoformat(cutoff_date())
        workbook=directory/'synthetic.xlsx';create_workbook(workbook,today)
        iid=import_workbook(workbook,db_path=database)
        manifest={'dataset':'artificial-v1','createdDate':today.isoformat(),'importId':iid,'database':str(database),
            'lastAdministrationDate':(today-timedelta(days=1)).isoformat(),'animalInventory':'1001','sharedInventory':'3001'}
        manifest_file.write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8')
    credentials=json.loads(credentials_file.read_text(encoding='utf-8')) if credentials_file.exists() else {}
    now=datetime.now(timezone.utc).isoformat()
    with db.connect() as conn:
        for role in ('zootechnician','veterinarian','operator','manager'):
            username='jury_'+role
            record=credentials.get(role)
            if not record:record={'username':username,'password':secrets.token_urlsafe(12)}
            existing=conn.execute('SELECT password_hash FROM users WHERE username=?',(username,)).fetchone()
            if existing and not verify_password(existing[0],record['password']):
                raise RuntimeError('Demo credentials do not match the database; restore the matching credentials.json')
            if not existing:
                conn.execute('INSERT INTO users(id,username,password_hash,role,created_at) VALUES(?,?,?,?,?)',
                    (uuid.uuid4().hex,username,hash_password(record['password']),role,now))
            credentials[role]=record
    credentials_file.write_text(json.dumps(credentials,ensure_ascii=False,indent=2),encoding='utf-8')
    return manifest,credentials


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('--directory',type=Path,required=True)
    args=parser.parse_args();manifest,credentials=prepare(args.directory)
    print('Artificial demo ready. Dataset date:',manifest['createdDate'])
    print('Local credentials (do not commit or publish this output):')
    for role,record in credentials.items():print(f"{role}: {record['username']} / {record['password']}")
