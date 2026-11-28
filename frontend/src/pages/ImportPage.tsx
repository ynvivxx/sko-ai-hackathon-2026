import { useRef, useState, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { importFile, getImports, type ImportSummary, ApiError, NetworkError } from '../lib/api'

function fmt(n: number | undefined | null) {
  if (n === null || n === undefined) return '—'
  return n.toLocaleString('ru-RU')
}

function kpiLabel(key: string): string {
  const map: Record<string, string> = {
    sourceRows: 'Исходных строк',
    sourceAnimals: 'Животных в источнике',
    normalizedAnimals: 'Строк животных обработано',
    resolvedEvents: 'Событий сопоставлено',
    unresolvedEvents: 'Не сопоставлено',
    ambiguousEvents: 'Неоднозначных',
    conflictEvents: 'Конфликтных',
    sourceEvents: 'Всего событий',
    invalidDates: 'Некорректных дат',
  }
  return map[key] ?? key
}

function kpiClass(key: string): string {
  if (['unresolvedEvents', 'conflictEvents', 'invalidDates'].includes(key)) return 'text-err-text'
  if (['ambiguousEvents'].includes(key)) return 'text-warn-text'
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
    invalidDates: 'Некорр. даты',
  }
  return map[key] ?? key
}

const SHEET_COLS = ['sourceRows', 'accepted', 'rejected', 'resolved', 'unresolved', 'ambiguous', 'invalidDates']

function ImportResult({ imp }: { imp: ImportSummary }) {
  const counts = imp.counts ?? {}
  const perSheet = imp.perSheet ?? {}
  const sheets = Object.keys(perSheet)

  const kpiKeys = ['sourceRows', 'normalizedAnimals', 'resolvedEvents', 'ambiguousEvents', 'conflictEvents', 'unresolvedEvents']

  return (
    <div className="space-y-4 mt-5">
      {imp.requiresReprocessing && <div role="alert" className="p-3 border border-err-border bg-err-bg text-err-text rounded">Этот импорт обработан старой версией. История может быть неполной. Требуется повторная обработка исходной книги.</div>}
      <div className="flex items-baseline gap-3">
        <span className="text-[15px] font-semibold text-text-primary">Результат импорта</span>
        <span className="mono text-xs text-text-muted">{imp.filename}</span>
        <span className="mono text-xs text-text-muted">{imp.importedAt ? new Date(imp.importedAt).toLocaleString('ru-RU') : ''}</span>
      </div>

      {/* KPI cards */}
      <div className="grid grid-cols-3 gap-3 xl:grid-cols-6">
        {kpiKeys.map(k => (
          <div key={k} className="kpi-card">
            <div className={`text-xl font-semibold mono ${kpiClass(k)}`}>{fmt(counts[k])}</div>
            <div className="text-xs text-text-secondary mt-1">{kpiLabel(k)}</div>
          </div>
        ))}
      </div>

      {/* Per-sheet table */}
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
  const fileRef = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [result, setResult] = useState<ImportSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const qc = useQueryClient()

  // On load: restore last import result from API
  const { data: imports } = useQuery({
    queryKey: ['imports'],
    queryFn: getImports,
    staleTime: 60_000,
  })

  useEffect(() => {
    if (!result && imports && imports.length > 0) {
      setResult(imports[0])
    }
  }, [imports, result])

  // Elapsed timer during upload
  useEffect(() => {
    if (!uploading) { setElapsed(0); return }
    const t = setInterval(() => setElapsed(e => e + 1), 1000)
    return () => clearInterval(t)
  }, [uploading])

  const handleUpload = async () => {
    if (!file) return
    setError(null)
    setUploading(true)
    try {
      const imp = await importFile(file)
      setResult(imp)
      qc.invalidateQueries({ queryKey: ['imports'] })
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 403) setError('Недостаточно прав для импорта')
        else setError(err.message)
      } else if (err instanceof NetworkError) {
        setError('Сервер недоступен')
      } else {
        setError('Ошибка при загрузке файла')
      }
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="max-w-5xl">
      <div className="panel p-5">
        <div className="text-[15px] font-semibold mb-4 text-text-primary">Загрузка файла реестра</div>

        <div className="flex gap-3 items-end flex-wrap">
          <div>
            <label className="label">Файл (.xlsx)</label>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="hidden"
              onChange={e => setFile(e.target.files?.[0] ?? null)}
            />
            <button
              className="btn-secondary"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
            >
              {file ? file.name : 'Выбрать файл'}
            </button>
            {file && (
              <span className="ml-2 text-xs text-text-muted mono">
                {(file.size / 1024).toFixed(0)} KB
              </span>
            )}
          </div>

          <button
            className="btn-primary"
            disabled={!file || uploading}
            onClick={handleUpload}
          >
            {uploading ? `Загрузка… ${elapsed}с` : 'Загрузить'}
          </button>

          {file && (
            <button
              className="btn-secondary text-xs"
              disabled={uploading}
              onClick={() => { setFile(null); if (fileRef.current) fileRef.current.value = '' }}
            >
              Сбросить
            </button>
          )}
        </div>

        {error && (
          <div className="mt-3 text-xs text-err-text bg-err-bg border border-err-border rounded px-2 py-1.5">
            {error}
          </div>
        )}
      </div>

      {result && <ImportResult imp={result} />}
    </div>
  )
}
