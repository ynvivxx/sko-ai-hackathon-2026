# BoviD backend

## Run

```powershell
cd backend
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --reload
```

API documentation: `http://127.0.0.1:8000/docs`

## Import

```powershell
curl.exe -F "file=@C:\Users\ynvivxx\Downloads\Кейс 1. Набор данных.xlsx" http://127.0.0.1:8000/api/imports
```
