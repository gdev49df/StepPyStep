# StepPyStep

Сайт для изучения Python новичками: короткие уроки, запуск кода в браузере (Pyodide) и ИИ-наставник, который подсказывает, а не решает за ученика.

## Структура
- `index.html`, `style.css`, `app.js` — интерфейс
- `lessons.js` — уроки, подсказки и автопроверки
- `py-worker.js` — Python в отдельном потоке (бесконечный цикл не вешает страницу)
- `config.js` — адрес ИИ-воркера
- `worker/` — Cloudflare Worker, который общается с ИИ (ключ хранится только там)

## Запуск локально
```
python3 -m http.server 8000
```
Откройте http://localhost:8000. Без воркера сайт работает в демо-режиме: наставник даёт заготовленные подсказки и объясняет ошибки.

## Подключение настоящего ИИ
```
cd worker
npx wrangler secret put GROQ_API_KEY
npx wrangler deploy
```
Адрес воркера впишите в `config.js` (`aiEndpoint`) и поправьте `ALLOWED_ORIGIN` в `worker/wrangler.toml` на адрес сайта.

## Публикация
GitHub Pages: Settings → Pages → ветка `main`, папка `/ (root)`.
