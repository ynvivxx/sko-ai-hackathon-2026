import { useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { getSourceRow } from '../lib/api'
import RequestFeedback from './RequestFeedback'

export default function SourceRowPanel({ sourceRowId, onClose }: { sourceRowId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  const query = useQuery({ queryKey: ['source-row', sourceRowId], queryFn: () => getSourceRow(sourceRowId) })

  return <dialog ref={dialog} className="source-dialog" aria-labelledby="source-row-title" onClose={onClose} onClick={event => {
    if (event.currentTarget === event.target) event.currentTarget.close()
  }}>
    <div className="source-body">
      <div className="panel-heading"><h2 id="source-row-title">Исходная запись</h2><button className="icon-button" aria-label="Закрыть исходную запись" onClick={() => dialog.current?.close()}><X size={20} aria-hidden="true" /></button></div>
      {query.isLoading && <p className="section-note" role="status">Загрузка записи…</p>}
      {query.error && <div className="section-note"><RequestFeedback message="Не удалось загрузить исходную строку." error={query.error} onRetry={() => void query.refetch()} /></div>}
      {query.data && <div className="section-note">
        <p className="mb-3">Лист «{query.data.sheet}» · строка {query.data.physicalRow}</p>
        <table className="tbl"><tbody>{Object.entries(query.data.values).map(([field, value]) => <tr key={field}>
          <th scope="row">{field}</th><td>{value == null || value === '' ? 'Не указано' : String(value)}</td>
        </tr>)}</tbody></table>
      </div>}
    </div>
  </dialog>
}
