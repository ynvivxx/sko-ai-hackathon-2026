import { useRef, useState, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { importFile, getImports, type ImportSummary, ApiError, NetworkError } from '../lib/api'
import { useAuth } from '../contexts/AuthContext'

function fmt(n: number | undefined | null) {
  if (n === null || n === undefined) return '—'
  return n.toLocaleString('ru-RU')
}

function kpiLabel(key: string): string {
  const map: Record<string, string> = {
    sourceRows: 'Исходных строк',
    sourceAnimals: 'Животных в источнике',
    normalizedAnimals: 'Карточек животных',
    resolvedEvents: 'Событий сопоставлено',
    unresolvedEvents: 'Не сопоставлено',
    ambiguousEvents: 'Неоднозначных',
    conflictEvents: 'Конфликтных',
    sourceEvents: 'Всего событий',
    invalidDates: 'Некорректных дат',
    invalidNumbers: 'Ошибок в числах',
  }
  return map[key] ?? key
}

function kpiClass(key: string): string {
  if (['conflictEvents', 'invalidDates', 'invalidNumbers'].includes(key)) return 'text-err-text'
  if (['ambiguousEvents', 'unresolvedEvents'].includes(key)) return 'text-warn-text'
  return 'text-text-primary'
}

function sheetCol(key: string): string {
  const map: Record<string, string> = {
    sourceRows: 'Строк',
    accepted: 'Принято',
    rejected: 'Требует проверки',
    resolved: 'Сопоставлено',
    unresolved: 'Не сопоставлено',
    ambiguous: 'Неоднозначных',
    conflict: 'Конфликтных',
    invalidDates: 'Некорр. даты',
    invalidNumbers: 'Ошибок в числах',
  }
  return map[key] ?? key
}

const SHEET_COLS = ['sourceRows', 'accepted', 'rejected', 'resolved', 'unresolved', 'ambiguous', 'conflict', 'invalidDates', 'invalidNumbers']

function ImportResult({ imp }: { imp: ImportSummary }) {
  const counts = imp.counts ?? {}
  const perSheet = imp.perSheet ?? {}
  const sheets = Object.keys(perSheet)

  const kpiKeys = ['sourceRows', 'normalizedAnimals', 'resolvedEvents', 'ambiguousEvents', 'conflictEvents', 'unresolvedEvents', 'invalidNumbers']

  return (
    <div className="space-y-4 mt-5">
      {imp.requiresReprocessing && <div role="alert" className="p-3 border border-err-border bg-err-bg text-err-text rounded">Этот импорт обработан старой версией. История может быть неполной. Требуется повторная обработка исходной книги.</div>}
      <div className="flex items-baseline gap-3">
        <span className="text-[15px] font-semibold text-text-primary">Результат импорта</span>
        <span className="mono text-xs text-text-muted">{imp.filename}</span>
        <span className="mono text-xs text-text-muted">{imp.importedAt ? new Date(imp.importedAt).toLocaleString('ru-RU') : ''}</span>
      </div>

      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {kpiKeys.map(k => (
          <div key={k} className="kpi-card">
            <div className={`text-xl font-semibold mono ${kpiClass(k)}`}>{fmt(counts[k])}</div>
            <div className="text-xs text-text-secondary mt-1">{kpiLabel(k)}</div>
          </div>
        ))}
      </div>

      {/* Per-sheet table */}
      <p className="text-xs text-text-secondary">Ошибки в числах считаются по ячейкам. Строки с предупреждениями сохраняются; сопоставление с животным не означает, что все показатели корректны.</p>
      {sheets.length > 0 && (
        <div className="panel overflow-x-auto">
          <table className="tbl">
            <thead>
              <tr>
                <th className="text-left">Лист</th>
                {SHEET_COLS.map(c => <th key={c} className="text-right">{sheetCol(c)}</th>)}
              </tr>
            </thead>
            <tbody>
              {sheets.map(sheet => {
                const row = perSheet[sheet] ?? {}
                return (
                  <tr key={sheet}>
                    <td className="mono">{sheet}</td>
                    {SHEET_COLS.map(c => (
                      <td key={c} className="mono text-right">{fmt(row[c])}</td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Raw counts for reference */}
      <details className="text-xs text-text-muted">
        <summary className="cursor-pointer select-none">Все счётчики</summary>
        <pre className="mt-2 p-3 bg-surface rounded mono text-xs overflow-x-auto">{JSON.stringify(counts, null, 2)}</pre>
      </details>
    </div>
  )
}

export default function ImportPage() {
  const { user } = useAuth()
  const canImport = user?.role === 'zootechnician'
  const busy = useRef(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [reprocess, setReprocess] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [result, setResult] = useState<ImportSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const qc = useQueryClient()

  // On load: restore last import result from API
  const { data: imports, error: historyError, isLoading: historyLoading, refetch: refreshHistory } = useQuery({
    queryKey: ['imports'],
    queryFn: getImports,
    staleTime: 60_000,
  })

  const savedResult = imports?.find(item => item.status === 'completed') ?? null
  const shownResult = result ?? savedResult

  // Elapsed timer during upload
  useEffect(() => {
    if (!uploading) return
    const t = setInterval(() => setElapsed(e => e + 1), 1000)
    return () => clearInterval(t)
  }, [uploading])

  const handleUpload = async () => {
    if (busy.current) return
    setError(null)
    setNotice(null)
    if (!canImport) { setError('Загружать книги может зоотехник.'); return }
    if (!file) { setError('Сначала выберите XLSX-файл.'); return }
    if (!file.name.toLowerCase().endsWith('.xlsx')) { setError('Выберите книгу Excel с расширением .xlsx.'); return }
    if (!file.size) { setError('Выбранный файл пуст.'); return }
    if (file.size > 200 * 1024 * 1024) { setError('Размер файла превышает 200 МБ.'); return }
    busy.current = true
    setElapsed(0)
    setUploading(true)
    try {
      const imp = await importFile(file, reprocess)
      setResult(imp)
      setNotice(imp.reused
        ? `Содержимое «${file.name}» уже загружено. Повторных записей не создано. Для нового расчёта включите повторную обработку.`
        : `Книга «${file.name}» обработана. Данные доступны в разделе «Животные».`)
      await qc.invalidateQueries()
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.status === 403 ? 'Недостаточно прав для импорта: нужна роль зоотехника.' : `${err.message} (HTTP ${err.status})`)
      } else if (err instanceof NetworkError) {
        setError('Нет соединения с API. Результат запроса неизвестен: проверьте историю импортов перед повторной отправкой.')
      } else {
        setError(err instanceof Error ? `Не удалось загрузить файл: ${err.message}` : 'Не удалось загрузить файл.')
      }
    } finally {
      busy.current = false
      setUploading(false)
    }
  }

  return (
    <div className="max-w-5xl space-y-5">
      <section className="panel p-5 space-y-4">
        <div><h1>Загрузить новую книгу</h1><p className="text-text-secondary mt-1">Выберите файл и нажмите «Загрузить». Сохранённые ранее данные показаны отдельно ниже.</p></div>
        {!canImport && <p className="text-warn-text bg-warn-bg border border-warn-border rounded p-3">Ваша роль позволяет просматривать результаты. Загрузку выполняет зоотехник.</p>}
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void handleUpload() }}>
          <label className="block"><span className="label">Новая книга Excel (.xlsx)</span><input
            ref={fileRef} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            disabled={uploading || !canImport}
            className="file-picker block w-full text-sm border border-border-field rounded-lg p-4 file:mr-3 file:border-0 file:rounded-md file:bg-primary file:px-3 file:py-2 file:text-white"
            onChange={event => { setFile(event.target.files?.[0] ?? null); setError(null); setNotice(null) }}
          /></label>
          {file && <div className="flex flex-wrap items-center justify-between gap-2 bg-surface border border-border rounded p-3"><span className="break-all">Выбрано: <strong>{file.name}</strong> <span className="text-text-muted">({(file.size / 1024).toFixed(0)} КБ)</span></span><button type="button" className="btn-secondary" disabled={uploading} onClick={() => { setFile(null); setError(null); setNotice('Выбор файла очищен. Данные в базе не удалялись.'); if (fileRef.current) fileRef.current.value = '' }}>Очистить выбор</button></div>}
          <label className="flex items-start gap-2"><input type="checkbox" checked={reprocess} disabled={uploading || !canImport} onChange={event => setReprocess(event.target.checked)} className="mt-1" /><span>Повторно обработать, даже если содержимое файла уже загружено<span className="block text-xs text-text-muted">Создаст новый результат обработки. Исходники и ручные записи сохраняются.</span></span></label>
          <div className="flex flex-wrap gap-3 items-center"><button type="submit" className="btn-primary" disabled={!file || uploading || !canImport}>{uploading ? `Обработка… ${elapsed} с` : 'Загрузить'}</button>{!file && <span className="text-xs text-text-muted">Для загрузки сначала выберите файл.</span>}</div>
        </form>
        {uploading && <div role="status" className="p-3 border border-border rounded bg-surface">Запрос отправлен. Сервер читает и проверяет книгу. Большой файл может обрабатываться несколько десятков секунд. Не отправляйте его повторно.</div>}
        {error && <div role="alert" className="p-3 text-err-text bg-err-bg border border-err-border rounded whitespace-pre-wrap">{error}</div>}
        {notice && <div role="status" className="p-3 text-ok-text bg-ok-bg border border-ok-border rounded">{notice}</div>}
        <details className="text-xs text-text-secondary"><summary className="cursor-pointer">Какую структуру принимает импорт</summary><p className="mt-2">Ожидаются листы: Реестр, Осеменения, Отёлы, Контрольные дойки, Ветжурнал, Ветмероприятия, Перемещения, Выбытие. Быки — справочник. Названия колонок должны соответствовать шаблону кейса. Произвольная таблица автоматически не преобразуется.</p></details>
      </section>
      <section>
        <div className="flex justify-between gap-3 items-center"><div><h2 className="font-semibold">Данные, уже сохранённые в базе</h2><p className="text-xs text-text-secondary mt-1">Этот отчёт не означает, что файл выбран для новой загрузки. Очистка выбора не удаляет историю.</p></div><button className="btn-secondary" disabled={uploading} onClick={() => refreshHistory()}>Обновить отчёт</button></div>
        {historyLoading && <p className="mt-3 text-text-muted">Загрузка истории…</p>}
        {historyError && <p role="alert" className="mt-3 text-err-text">История не загрузилась: {historyError.message}</p>}
        {shownResult ? <ImportResult imp={shownResult} /> : !historyLoading && !historyError && <div className="panel mt-3 p-4 text-text-muted">Успешных импортов пока нет. Загрузите первую книгу.</div>}
      </section>
    </div>
  )
}
