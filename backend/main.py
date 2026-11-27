import json
import tempfile
from pathlib import Path

from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from db import connect, init_db
from importer import import_workbook


app = FastAPI(
    title="BoviD Digital Passport",
    version="0.1.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
def startup():
    init_db()


def current_import_id(db):
    row = db.execute(
        "SELECT id FROM imports ORDER BY imported_at DESC LIMIT 1"
    ).fetchone()
    if row is None:
        return None
    return row["id"]


@app.post("/api/imports")
async def upload_import(file: UploadFile = File(...), x_role: str | None = Header(default=None)):
    if x_role not in (None, "zootechnician", "veterinarian", "operator", "manager"):
        raise HTTPException(status_code=400, detail="Unsupported X-Role")

    if not file.filename.lower().endswith(".xlsx"):
        raise HTTPException(status_code=400, detail="Only .xlsx files are supported")

    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / file.filename
        path.write_bytes(await file.read())
        import_id = import_workbook(path)

    with connect() as db:
        row = db.execute(
            "SELECT * FROM imports WHERE id=?", (import_id,)
        ).fetchone()
        return {
            "importId": row["id"],
            "status": row["status"],
            "fileName": row["file_name"],
            "importedAt": row["imported_at"],
            "counts": json.loads(row["counts_json"]),
            "missingSheets": json.loads(row["problems_json"]),
        }


@app.get("/api/imports/{import_id}")
def get_import(import_id: str):
    with connect() as db:
        row = db.execute(
            "SELECT * FROM imports WHERE id=?", (import_id,)
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Import not found")
        return {
            "importId": row["id"],
            "status": row["status"],
            "fileName": row["file_name"],
            "importedAt": row["imported_at"],
            "counts": json.loads(row["counts_json"]),
            "missingSheets": json.loads(row["problems_json"]),
        }


@app.get("/api/herd/summary")
def herd_summary():
    with connect() as db:
        import_id = current_import_id(db)
        if import_id is None:
            return {"importId": None, "animals": {"total": 0, "active": 0,
                                                 "sold": 0, "unknown": 0},
                    "groups": [], "attention": {}}

        animals = db.execute(
            "SELECT status,current_group,missing_json FROM animals WHERE import_id=?",
            (import_id,),
        ).fetchall()
        groups = {}
        sold = 0
        active = 0
        unknown = 0
        missing_counts = {}
        for animal in animals:
            group = animal["current_group"] or "Не указана"
            groups[group] = groups.get(group, 0) + 1
            status = (animal["status"] or "").lower()
            if "прод" in status or "выб" in status:
                sold += 1
            elif "актив" in status:
                active += 1
            else:
                unknown += 1
            for field in json.loads(animal["missing_json"]):
                missing_counts[field] = missing_counts.get(field, 0) + 1

        problems = db.execute(
            "SELECT code,count(*) AS count FROM problems "
            "WHERE import_id=? GROUP BY code",
            (import_id,),
        ).fetchall()
        attention = {problem["code"]: problem["count"] for problem in problems}
        attention.update(missing_counts)

        return {
            "importId": import_id,
            "animals": {
                "total": len(animals),
                "active": active,
                "sold": sold,
                "unknown": unknown,
            },
            "groups": [
                {"name": name, "count": count}
                for name, count in sorted(groups.items(), key=lambda item: item[0])
            ],
            "attention": attention,
        }


@app.get("/api/animals")
def list_animals(search: str | None = None, problem: str | None = None,
                 limit: int = 100):
    with connect() as db:
        import_id = current_import_id(db)
        if import_id is None:
            return {"items": [], "total": 0}

        sql = "SELECT * FROM animals WHERE import_id=?"
        params = [import_id]
        if search:
            sql += (" AND (inventory_number LIKE ? OR inj LIKE ? "
                     "OR name LIKE ?)")
            pattern = f"%{search}%"
            params.extend([pattern, pattern, pattern])
        if problem:
            sql += " AND id IN (SELECT animal_id FROM problems WHERE code=? AND import_id=?)"
            params.extend([problem, import_id])
        sql += " ORDER BY inventory_number LIMIT ?"
        params.append(max(1, min(limit, 500)))
        rows = db.execute(sql, params).fetchall()
        items = []
        for row in rows:
            items.append({
                "id": row["id"],
                "inventoryNumber": row["inventory_number"],
                "inj": row["inj"],
                "name": row["name"],
                "status": row["status"],
                "currentGroup": row["current_group"],
                "missing": json.loads(row["missing_json"]),
            })
        count = len(items)
        return {"items": items, "total": count}


@app.get("/api/animals/{animal_id}")
def animal_detail(animal_id: str):
    with connect() as db:
        row = db.execute("SELECT * FROM animals WHERE id=?", (animal_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Animal not found")

        event_rows = db.execute(
            "SELECT * FROM events WHERE animal_id=? "
            "ORDER BY event_date IS NULL, event_date",
            (animal_id,),
        ).fetchall()
        events = []
        for event in event_rows:
            events.append({
                "id": event["id"],
                "type": event["type"],
                "date": event["event_date"],
                "rawDate": event["raw_date"],
                "data": json.loads(event["data_json"]),
                "source": {
                    "sheet": event["source_sheet"],
                    "row": event["source_row"],
                    "kind": event["source"],
                },
                "resolutionStatus": event["resolution_status"],
            })

        problems = db.execute(
            "SELECT * FROM problems WHERE animal_id=?",
            (animal_id,),
        ).fetchall()
        return {
            "id": row["id"],
            "identity": {
                "inj": row["inj"],
                "inventoryNumber": row["inventory_number"],
                "name": row["name"],
                "sex": row["sex"],
                "breed": row["breed"],
                "birthDate": row["birth_date"],
                "mother": row["mother"],
                "father": row["father"],
                "origin": row["origin"],
                "status": row["status"],
                "currentGroup": row["current_group"],
            },
            "completeness": {
                "status": "complete" if not json.loads(row["missing_json"]) else "incomplete",
                "missing": json.loads(row["missing_json"]),
            },
            "events": events,
            "problems": [
                {
                    "id": problem["id"],
                    "code": problem["code"],
                    "severity": problem["severity"],
                    "title": problem["title"],
                    "message": problem["message"],
                    "source": {
                        "sheet": problem["source_sheet"],
                        "row": problem["source_row"],
                    },
                }
                for problem in problems
            ],
        }


@app.get("/api/problems")
def list_problems(code: str | None = None, limit: int = 200):
    with connect() as db:
        import_id = current_import_id(db)
        if import_id is None:
            return {"items": [], "total": 0}

        sql = "SELECT * FROM problems WHERE import_id=?"
        params = [import_id]
        if code:
            sql += " AND code=?"
            params.append(code)
        sql += " ORDER BY severity DESC LIMIT ?"
        params.append(max(1, min(limit, 500)))
        rows = db.execute(sql, params).fetchall()
        items = [
            {
                "id": row["id"],
                "animalId": row["animal_id"],
                "code": row["code"],
                "severity": row["severity"],
                "title": row["title"],
                "message": row["message"],
                "source": {"sheet": row["source_sheet"], "row": row["source_row"]},
                "details": json.loads(row["details_json"]),
            }
            for row in rows
        ]
        return {"items": items, "total": len(items)}


@app.post("/api/events")
def create_event(payload: dict, x_role: str | None = Header(default=None)):
    if x_role not in (None, "operator", "zootechnician", "veterinarian", "manager"):
        raise HTTPException(status_code=400, detail="Unsupported X-Role")

    allowed_types = {
        "insemination",
        "calving",
        "treatment",
        "vet_activity",
        "movement",
        "exit",
        "milk_test",
    }
    event_type = payload.get("type")
    if event_type not in allowed_types:
        raise HTTPException(status_code=400, detail="Unsupported event type")

    with connect() as db:
        import_id = current_import_id(db)
        if import_id is None:
            raise HTTPException(status_code=409, detail="Import data before creating events")

        animal_id = payload.get("animalId")
        inventory_number = payload.get("inventoryNumber")
        if animal_id is None and inventory_number:
            normalized_inventory = str(inventory_number).strip()
            if normalized_inventory.endswith(".0"):
                normalized_inventory = normalized_inventory[:-2]
            row = db.execute(
                "SELECT id FROM animals WHERE import_id=? AND inventory_number=?",
                (import_id, normalized_inventory),
            ).fetchone()
            if row:
                animal_id = row["id"]

        if animal_id is None:
            raise HTTPException(status_code=404, detail="Animal not found")

        animal = db.execute(
            "SELECT id FROM animals WHERE id=? AND import_id=?",
            (animal_id, import_id),
        ).fetchone()
        if animal is None:
            raise HTTPException(status_code=404, detail="Animal not found")

        data = dict(payload)
        data.pop("animalId", None)
        data.pop("inventoryNumber", None)
        data.pop("type", None)

        cursor = db.execute(
            """INSERT INTO events
               (import_id,animal_id,type,event_date,raw_date,data_json,
                source_sheet,source_row,source,resolution_status)
               VALUES (?, ?, ?, ?, ?, ?, 'manual', 0, 'manual', 'resolved')""",
            (
                import_id,
                animal_id,
                event_type,
                payload.get("date"),
                payload.get("date"),
                json.dumps(data, ensure_ascii=False),
            ),
        )
        return {
            "id": cursor.lastrowid,
            "animalId": animal_id,
            "type": event_type,
            "date": payload.get("date"),
            "source": {"sheet": "manual", "row": 0, "kind": "manual"},
            "resolutionStatus": "resolved",
        }

