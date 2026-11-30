import { RefreshCw } from 'lucide-react'

const updatedTime = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Etc/GMT-5',
})

export default function OperatorRefresh({ label = 'Обновлено', updatedAt, refreshing, onRefresh }: {
  label?: string
  updatedAt: number
  refreshing: boolean
  onRefresh: () => void
}) {
  return <div className="operator-refresh">
    {updatedAt > 0 && <span>{label} <time dateTime={new Date(updatedAt).toISOString()}>{updatedTime.format(updatedAt)}</time> (UTC+5)</span>}
    <button type="button" className="btn-secondary" disabled={refreshing} onClick={onRefresh}>
      <RefreshCw size={15} aria-hidden="true" />{refreshing ? 'Обновляем…' : 'Обновить'}
    </button>
  </div>
}
