import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Droplets } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { getAnimalMilkRestrictions, getEventHistory, type MilkTreatment } from '../lib/api'
import { formatMilkTime, milkReferenceAt, MILK_END_UNKNOWN, MILK_REASONS, MILK_STATUSES } from '../lib/milkRestrictions'
import { dateLabel, NOT_SPECIFIED, type AnimalChoice } from '../lib/presentation'
import ManualEventDialog from './ManualEventDialog'
import MilkReviewDialog from './MilkReviewDialog'
import MilkStatusBadge from './MilkStatusBadge'
import DataNotice from './DataNotice'
import { milkGuidance } from '../lib/dataGuidance'

function ManualMilkReview({ eventId, animal, onClose, onSaved }: {
  eventId: number
  animal: AnimalChoice
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const query = useQuery({ queryKey: ['event-revisions', String(eventId)], queryFn: () => getEventHistory(eventId), staleTime: 0 })
  if (query.isPending || (!query.isFetchedAfterMount && query.isFetching)) return <p className="section-note" role="status">Загрузка записи лечения…</p>
  if (query.error && !query.data) return <div className="section-note space-y-2">
    <p className="text-err-text" role="alert">Не удалось загрузить лечение. {query.error.message}</p>
    <button type="button" className="btn-secondary" onClick={() => void query.refetch()}>Повторить</button>
    <button type="button" className="btn-secondary ml-2" onClick={onClose}>Закрыть</button>
  </div>
  if (!query.data) return null
  return <ManualEventDialog action={{ kind: 'correct', event: query.data.event }} animal={animal} role="veterinarian"
    milkConfirmation onClose={onClose} onSaved={onSaved} />
}

function TreatmentRestriction({ treatment, onSource, onReview }: {
  treatment: MilkTreatment
  onSource: (id: string) => void
  onReview?: (treatment: MilkTreatment) => void
}) {
  return <article className="milk-treatment">
    <div className="milk-treatment-heading">
      <h3>Лечение · {treatment.date ? dateLabel(treatment.date) : 'Дата не указана'}</h3>
      <MilkStatusBadge status={treatment.status} />
    </div>
    <dl className="milk-treatment-facts">
      <div><dt>Причина состояния</dt><dd>{MILK_REASONS[treatment.reason] ?? NOT_SPECIFIED}</dd></div>
      <div><dt>Препарат</dt><dd>{treatment.drug || NOT_SPECIFIED}</dd></div>
      <div><dt>Срок</dt><dd>{treatment.until ? formatMilkTime(treatment.until) : MILK_END_UNKNOWN}</dd></div>
      <div><dt>Автор подтверждения</dt><dd>{treatment.basis ? treatment.confirmedBy || NOT_SPECIFIED : NOT_SPECIFIED}</dd></div>
      <div className="milk-treatment-basis"><dt>Основание</dt><dd>{treatment.basis || NOT_SPECIFIED}</dd></div>
    </dl>
    <DataNotice guidance={milkGuidance(treatment.status)}>
      {onReview && <button type="button" className="btn-secondary" onClick={() => onReview(treatment)}>Уточнить ограничение</button>}
      {treatment.source.sourceRowId != null && <button className="text-action" type="button"
        onClick={() => onSource(String(treatment.source.sourceRowId))}>Исходная запись</button>}
    </DataNotice>
  </article>
}

export default function PassportMilkRestrictions({ animal, importId, asOf, onSource }: {
  animal: AnimalChoice
  importId?: string
  asOf?: string
  onSource: (id: string) => void
}) {
  const { user } = useAuth()
  const [selected, setSelected] = useState<MilkTreatment | null>(null)
  const [notice, setNotice] = useState('')
  const at = milkReferenceAt(asOf)
  const query = useQuery({
    queryKey: ['milk-restrictions', 'animal', animal.id, importId, at],
    queryFn: () => getAnimalMilkRestrictions(animal.id, { import_id: importId, at }),
  })
  const data = query.data
  const treatments = data?.treatments.toSorted((a, b) => MILK_STATUSES.indexOf(a.status) - MILK_STATUSES.indexOf(b.status)) ?? []
  const [primary, ...others] = treatments
  const onReview = user?.role === 'veterinarian' ? (treatment: MilkTreatment) => { setNotice(''); setSelected(treatment) } : undefined
  const onClose = () => setSelected(null)
  const onSaved = () => { setSelected(null); setNotice('Уточнение ограничения сохранено.') }

  return <section className="panel passport-milk" aria-labelledby="passport-milk-title">
    <div className="panel-heading"><h2 id="passport-milk-title"><Droplets size={19} aria-hidden="true" /> Ограничения по молоку</h2>
      {data && <MilkStatusBadge status={data.status} />}</div>
    {query.isPending && <p className="section-note" role="status">Загрузка ограничений…</p>}
    {query.error && <div className="section-note"><p className="text-err-text" role="alert">Не удалось загрузить ограничения. {query.error.message}</p>
      <button type="button" className="btn-secondary mt-2" onClick={() => void query.refetch()}>Повторить</button></div>}
    {data && <div className="passport-milk-body">
      <div className="milk-summary"><p><strong>{data.until ? 'Срок до ' + formatMilkTime(data.until) : MILK_END_UNKNOWN}</strong></p>
        <p>По состоянию на {formatMilkTime(data.at)}</p></div>
      {data.hasUncertainty && data.status === 'restricted' && <DataNotice guidance={{...milkGuidance('needs_review'),title:'Кроме действующего ограничения есть неуточнённые лечения',meaning:'Окончание известного срока не подтверждает завершение остальных ограничений. Проверьте каждую запись отдельно.'}} />}
      {!primary && <DataNotice guidance={milkGuidance(data.status)} />}
      {notice && <p className="manual-event-notice" role="status">{notice}</p>}
      {primary ? <TreatmentRestriction treatment={primary} onSource={onSource} onReview={onReview} />
        : <p className="text-sm text-text-muted">Записей лечения на эту дату нет.</p>}
      {others.length > 0 && <details className="milk-other-treatments"><summary>Другие записи лечения · {others.length}</summary>
        {others.map(treatment => <TreatmentRestriction key={treatment.eventId} treatment={treatment} onSource={onSource} onReview={onReview} />)}
      </details>}
    </div>}
    {selected && onReview && (selected.source.kind === 'manual'
      ? <ManualMilkReview key={selected.eventId} eventId={selected.eventId} animal={animal} onClose={onClose} onSaved={onSaved} />
      : <MilkReviewDialog key={selected.eventId} treatment={selected} onClose={onClose} onSaved={onSaved} reread={async id => {
        const result = await query.refetch({ throwOnError: true })
        const latest = result.data?.treatments.find(treatment => treatment.eventId === id)
        if (!latest || latest.source.kind === 'manual') throw new Error('Лечение больше недоступно в этом паспорте.')
        return latest
      }} />)}
  </section>
}
