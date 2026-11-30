import { useRef, useState, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { previewImportFile, getImportPreview, confirmImportPreview, activateImport, getImports, type ImportSummary, ApiError, NetworkError } from '../lib/api'
import { useSearchParams } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import DataNotice from '../components/DataNotice'
import RequestFeedback from '../components/RequestFeedback'
import { oldImportGuidance } from '../lib/dataGuidance'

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
      {imp.requiresReprocessing && <DataNotice guidance={oldImportGuidance} />}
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
  const [params,setParams] = useSearchParams()
  const previewId = params.get('preview') ?? ''
  const canImport = user?.role === 'zootechnician'
  const busy = useRef(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [reprocess, setReprocess] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [activating,setActivating] = useState(false)
  const [accepted,setAccepted] = useState(false)
  const [restoreId,setRestoreId] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const [result, setResult] = useState<ImportSummary | null>(null)
  const [error, setError] = useState<{ message: string; cause?: Error } | null>(null)
  const qc = useQueryClient()

  // On load: restore last import result from API
  const { data: imports, error: historyError, isLoading: historyLoading, refetch: refreshHistory } = useQuery({
    queryKey: ['imports'],
    queryFn: getImports,
    staleTime: 60_000,
  })

  const savedResult = imports?.find(item => item.isActive) ?? null
  const previewQuery = useQuery({queryKey:['import-preview',previewId],queryFn:()=>getImportPreview(previewId),enabled:canImport && !!previewId})
  const preview = canImport ? previewQuery.data : undefined
  const shownResult = preview?.status === 'ready' ? preview.summary : result ?? preview?.result ?? savedResult
  const stalePreview = !!preview && imports !== undefined && preview.baseImportId !== (savedResult?.id ?? null)
  useEffect(()=>setAccepted(false),[previewId])

  // Elapsed timer during upload
  useEffect(() => {
    if (!uploading && !activating) return
    const t = setInterval(() => setElapsed(e => e + 1), 1000)
    return () => clearInterval(t)
  }, [uploading,activating])

  const handleUpload = async () => {
    if (busy.current) return
    setError(null)
    setNotice(null)
    if (!canImport) return
    if (!file) { setError({ message: 'Сначала выберите XLSX-файл.' }); return }
    if (!file.name.toLowerCase().endsWith('.xlsx')) { setError({ message: 'Выберите книгу Excel с расширением .xlsx.' }); return }
    if (!file.size) { setError({ message: 'Выбранный файл пуст.' }); return }
    if (file.size > 200 * 1024 * 1024) { setError({ message: 'Размер файла превышает 200 МБ.' }); return }
    busy.current = true
    setElapsed(0)
    setUploading(true)
    try {
      const imp = await previewImportFile(file, reprocess)
      setParams({preview:imp.previewId})
      qc.setQueryData(['import-preview',imp.previewId],imp)
      setNotice('Книга проверена на копии базы. Действующий реестр ещё не изменён. Проверьте результат и подтвердите активацию ниже.')
      await qc.invalidateQueries()
    } catch (err) {
      setError({
        message: err instanceof NetworkError
          ? 'Результат загрузки неизвестен. Проверьте отчёт перед повторной отправкой.'
          : 'Не удалось проверить книгу.',
        cause: err instanceof ApiError || err instanceof NetworkError ? err : undefined,
      })
    } finally {
      busy.current = false
      setUploading(false)
    }
  }

  const activate = async (restore: boolean) => {
    if (busy.current || !canImport) return
    if (!restore && (!preview || !accepted || stalePreview)) return
    if (restore && !restoreId) return
    busy.current=true; setActivating(true); setElapsed(0); setError(null)
    try {
      if (restore) {
        await activateImport(restoreId,savedResult?.id ?? null)
        setResult(imports?.find(item=>item.id===restoreId) ?? null)
        setParams({}); setRestoreId('')
        setNotice('Выбран предыдущий реестр. Исходники и ручные события не удалены.')
      } else {
        const active = await confirmImportPreview(preview!.previewId)
        setResult(active); setParams({})
        setNotice('Книга активирована. Новый реестр доступен всем ролям на этом сервере.')
      }
      await qc.invalidateQueries()
    } catch (err) {
      setError({
        message: 'Не удалось изменить действующий реестр.',
        cause: err instanceof ApiError || err instanceof NetworkError ? err : undefined,
      })
      await refreshHistory()
    } finally {busy.current=false;setActivating(false);setAccepted(false)}
  }

  return (
    <div className="max-w-5xl space-y-5">
      {canImport && <section className="panel p-5 space-y-4">
        <div><h1>Загрузить новую книгу</h1><p className="text-text-secondary mt-1">Сначала проверяем книгу на копии базы. Действующий реестр изменится только после вашего подтверждения. При активации обработка выполняется повторно с учётом свежих записей сотрудников.</p></div>
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void handleUpload() }}>
          <label className="block"><span className="label">Новая книга Excel (.xlsx)</span><input
            ref={fileRef} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            disabled={uploading || activating}
            className="file-picker block w-full text-sm border border-border-field rounded-lg p-4 file:mr-3 file:border-0 file:rounded-md file:bg-primary file:px-3 file:py-2 file:text-white"
            onChange={event => { setFile(event.target.files?.[0] ?? null); setError(null); setNotice(null) }}
          /></label>
          {file && <div className="flex flex-wrap items-center justify-between gap-2 bg-surface border border-border rounded p-3"><span className="break-all">Выбрано: <strong>{file.name}</strong> <span className="text-text-muted">({(file.size / 1024).toFixed(0)} КБ)</span></span><button type="button" className="btn-secondary" disabled={uploading} onClick={() => { setFile(null); setError(null); setNotice('Выбор файла очищен. Данные в базе не удалялись.'); if (fileRef.current) fileRef.current.value = '' }}>Очистить выбор</button></div>}
          <label className="flex items-start gap-2"><input type="checkbox" checked={reprocess} disabled={uploading} onChange={event => setReprocess(event.target.checked)} className="mt-1" /><span>Повторно обработать, даже если содержимое файла уже загружено<span className="block text-xs text-text-muted">Создаст новый результат обработки. Исходники и ручные записи сохраняются.</span></span></label>
          <div className="flex flex-wrap gap-3 items-center"><button type="submit" className="btn-primary" disabled={!file || uploading}>{uploading ? `Обработка… ${elapsed} с` : 'Загрузить'}</button>{!file && <span className="text-xs text-text-muted">Для загрузки сначала выберите файл.</span>}</div>
        </form>
        {uploading && <div role="status" className="p-3 border border-border rounded bg-surface">Запрос отправлен. Сервер читает и проверяет книгу. Большой файл может обрабатываться несколько десятков секунд. Не отправляйте его повторно.</div>}
        {error && <div className="p-3 bg-err-bg border border-err-border rounded"><RequestFeedback message={error.message} error={error.cause} /></div>}
        {notice && <div role="status" className="p-3 text-ok-text bg-ok-bg border border-ok-border rounded">{notice}</div>}
        <details className="text-xs text-text-secondary"><summary className="cursor-pointer">Какую структуру принимает импорт</summary><p className="mt-2">Ожидаются листы: Реестр, Осеменения, Отёлы, Контрольные дойки, Ветжурнал, Ветмероприятия, Перемещения, Выбытие. Быки — справочник. Названия колонок должны соответствовать шаблону кейса. Произвольная таблица автоматически не преобразуется.</p></details>
      </section>}
      {!canImport && <header className="page-heading"><h1>Отчёт об импорте</h1></header>}
      {canImport && previewId && previewQuery.isPending && <p role="status">Восстанавливаем результат проверки…</p>}
      {canImport && previewQuery.error && <RequestFeedback message="Не удалось открыть предварительную проверку." error={previewQuery.error} />}
      {preview?.status === 'ready' && <section className="panel p-4 space-y-3">
        <h2>Проверка перед активацией · {preview.fileName}</h2>
        <p>Карточек в действующем реестре: <strong>{fmt(preview.delta.before)}</strong> → в новой книге: <strong>{fmt(preview.delta.after)}</strong>.</p>
        <p>Добавится в набор: {fmt(preview.delta.added)} · не войдёт в новый набор: {fmt(preview.delta.removed)}. Исторические импорты не удаляются.</p>
        <p className="text-sm text-text-secondary">Результат и предупреждения по листам показаны ниже. Подтверждение доступно до {new Date(preview.expiresAt).toLocaleString('ru-RU')}.</p>
        {stalePreview && <p role="alert" className="text-err-text">Действующий реестр изменился после проверки. Загрузите книгу заново для сравнения с актуальным набором.</p>}
        <label className="flex gap-2"><input type="checkbox" checked={accepted} disabled={activating || stalePreview} onChange={event=>setAccepted(event.target.checked)} />Я проверил результат и подтверждаю замену действующего реестра.</label>
        <button type="button" className="btn-primary" disabled={!accepted || stalePreview || activating || uploading} onClick={()=>void activate(false)}>{activating ? `Активируем · ${elapsed} с` : 'Подтвердить и активировать'}</button>
      </section>}
      <section>
        <div className="flex justify-between gap-3 items-center">
          {canImport && <h2 className="font-semibold">{preview?.status === 'ready' ? 'Результат предварительной проверки' : 'Данные, уже сохранённые в базе'}</h2>}
          <button className="btn-secondary ml-auto" disabled={uploading} onClick={() => refreshHistory()}>Обновить отчёт</button>
        </div>
        {historyLoading && <p className="mt-3 text-text-muted">Загрузка истории…</p>}
        {historyError && <div className="mt-3"><RequestFeedback message="Не удалось загрузить отчёт." error={historyError} /></div>}
        {savedResult && <p className="mt-3">Действующий реестр: <strong>{savedResult.filename}</strong> · {fmt(savedResult.counts.normalizedAnimals)} карточек.</p>}
        {canImport && imports && imports.some(item=>item.status==='completed' && !item.isActive) && <div className="panel mt-3 p-3 flex flex-wrap gap-3 items-end">
          <label><span className="label">Вернуть предыдущий завершённый набор</span><select className="select" value={restoreId} onChange={event=>setRestoreId(event.target.value)} disabled={activating || uploading}>
            <option value="">Выберите импорт</option>{imports.filter(item=>item.status==='completed' && !item.isActive).map(item=><option key={item.id} value={item.id}>{item.filename} · {new Date(item.importedAt).toLocaleString('ru-RU')} · {fmt(item.counts.normalizedAnimals)} карточек</option>)}
          </select></label><button className="btn-secondary" disabled={!restoreId || activating || uploading} onClick={()=>void activate(true)}>Вернуть выбранный набор</button>
        </div>}
        {shownResult ? <ImportResult imp={shownResult} /> : !historyLoading && !historyError && <div className="panel mt-3 p-4 text-text-muted">Успешных импортов пока нет.{canImport && ' Загрузите первую книгу.'}</div>}
      </section>
    </div>
  )
}
