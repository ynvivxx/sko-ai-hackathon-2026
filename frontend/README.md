# BoviD frontend

React, TypeScript, Vite, Tailwind, TanStack Query, React Router. Для жюри — корневой README и `python demo.py`: API и интерфейс с одного адреса.

## Разработка

Node.js 22.13+. Из frontend:

```sh
npm ci
npm run dev
```

По умолчанию запросы /api проксируются на http://127.0.0.1:8000. Оставьте VITE_API_URL пустым для этого режима. Для отдельного адреса используйте .env.example и согласованный CORS. Переменные Vite встраиваются при сборке.

Проверки: `npm test`, `npm run build`. Записи хранятся на backend; браузер сохраняет токен и параметры навигации. Истёкший токен требует нового входа, сетевой сбой сам по себе не должен удалять сессию.
