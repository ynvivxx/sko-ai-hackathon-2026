import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Droplets } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { getAnimalMilkRestrictions, getEventHistory, type MilkTreatment } from '../lib/api'
import { formatMilkTime, milkReferenceAt, MILK_END_UNKNOWN, MILK_REASONS, MILK_STATUSES } from '../lib/milkRestrictions'
import { operatorRefreshOptions } from '../lib/operatorAnalytics'
import { dateLabel, NOT_SPECIFIED, type AnimalChoice } from '../lib/presentation'
import ManualEventDialog from './ManualEventDialog'
import MilkReviewDialog from './MilkReviewDialog'
import MilkStatusBadge from './MilkStatusBadge'
import RequestFeedback from './RequestFeedback'

function ManualMilkReview({ eventId, animal, onClose, onSaved }: {
  eventId: number
  animal: AnimalChoice
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const query = useQuery({ queryKey: ['event-revisions', String(eventId)], queryFn: () => getEventHistory(eventId), staleTime: 0 })
  if (query.isPending || (!query.isFetchedAfterMount && query.isFetching)) return <p role="status">Загрузка лечения…</p>
  if (query.error && !query.data) return <div>
    <RequestFeedback message="Не удалось загрузить лечение." error={query.error} onRetry={() => void query.refetch()} />
    <button type="button" className="text-action" onClick={onClose}>Закрыть</button>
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
      <div><dt>Причина</dt><dd>{MILK_REASONS[treatment.reason] ?? NOT_SPECIFIED}</dd></div>
      <div><dt>Препарат</dt><dd>{treatment.drug || NOT_SPECIFIED}</dd></div>
      <div><dt>Срок</dt><dd>{treatment.until ? formatMilkTime(treatment.until) : MILK_END_UNKNOWN}</dd></div>
      <div><dt>Подтвердил</dt><dd>{(treatment.basis && treatment.confirmedBy) || NOT_SPECIFIED}</dd></div>
      <div className="milk-treatment-basis"><dt>Основание</dt><dd>{treatment.basis || NOT_SPECIFIED}</dd></div>
    </dl>
    <div className="milk-treatment-actions">
      {onReview && <button type="button" className="btn-secondary" onClick={() => onReview(treatment)}>Уточнить ограничение</button>}
      {treatment.source.sourceRowId != null && <button className="text-action" type="button"
        onClick={() => onSource(String(treatment.source.sourceRowId))}>Исходная запись</button>}
    </div>
  </article>
}

export default function PassportMilkRestrictions({ animal, importId, asOf, referenceAt, showAll, currentImport, onSource }: {
  animal: AnimalChoice
  importId?: string
  asOf?: string
  referenceAt?: string
  showAll: boolean
  currentImport: boolean
  onSource: (id: string) => void
}) {
  const { user } = useAuth()
  const [selected, setSelected] = useState<MilkTreatment | null>(null)
  const [notice, setNotice] = useState('')
  const at = referenceAt ?? milkReferenceAt(asOf)
  const query = useQuery({
    ...(user?.role === 'operator' ? operatorRefreshOptions : {}),
    queryKey: ['milk-restrictions', 'animal', animal.id, importId, at],
    queryFn: () => getAnimalMilkRestrictions(animal.id, { import_id: importId, at }),
  })
  const data = query.data
  const treatments = data?.treatments.toSorted((a, b) => MILK_STATUSES.indexOf(a.status) - MILK_STATUSES.indexOf(b.status)) ?? []
  const governing = treatments.filter(treatment => treatment.status === 'restricted' && treatment.until === data?.until)
  const remaining = treatments.filter(treatment => !governing.includes(treatment))
  const firstReview = treatments.find(treatment => treatment.status === 'needs_review')
  const canReview = (treatment: MilkTreatment) => !!treatment.date && (treatment.source.kind === 'manual' || currentImport)
  const nextReview = treatments.find(treatment => treatment.status === 'needs_review' && canReview(treatment))
  const onReview = user?.role === 'veterinarian' ? (treatment: MilkTreatment) => { setNotice(''); setSelected(treatment) } : undefined
  const onClose = () => setSelected(null)
  const onSaved = () => { setSelected(null); setNotice('Уточнение ограничения сохранено.') }

  if (!data && query.isPending) return <p className="identity-meta" role="status">Проверяем ограничения по молоку…</p>
  if (!showAll && data?.status === 'no_recorded_restriction' && !query.error && !selected && !notice) return null

  return <section className={'passport-priority passport-milk' + (data?.status === 'restricted' ? ' passport-priority--restricted' : data?.status === 'needs_review' ? ' passport-priority--review' : '')}
    aria-label="Ограничения по молоку">
    {query.error && <RequestFeedback message={data ? 'Не удалось обновить ограничения по молоку. Показаны последние полученные данные.' : 'Не удалось проверить ограничения по молоку.'}
      error={query.error} onRetry={() => void query.refetch()} />}
    {data && <>
      <h3 className="passport-priority-title"><Droplets size={18} aria-hidden="true" /><MilkStatusBadge status={data.status} /></h3>
      {referenceAt && <p className="text-sm">На {formatMilkTime(data.at)}</p>}
      {data.status === 'restricted' && <>
        <p><strong>{data.until ? 'Срок до ' + formatMilkTime(data.until) : MILK_END_UNKNOWN}</strong></p>
        {governing[0] && <p>Основание: {governing[0].basis || NOT_SPECIFIED}{governing.length > 1 && ' · ещё ' + (governing.length - 1)}</p>}
        {data.hasUncertainty && <p className="text-sm">Есть и неуточнённые лечения.</p>}
      </>}
      {data.status === 'needs_review' && <p className="text-sm">{MILK_REASONS[firstReview?.reason ?? ''] ?? MILK_END_UNKNOWN}</p>}
      {onReview && nextReview && <button type="button" className="btn-secondary" onClick={() => onReview(nextReview)}>Уточнить лечение</button>}
      {!!treatments.length && <details className="disclosure milk-other-treatments">
        <summary>Лечения и источники · {treatments.length}</summary>
        <p className="text-sm text-text-secondary">По состоянию на {formatMilkTime(data.at)}</p>
        {[...governing, ...remaining].map(treatment => <TreatmentRestriction key={treatment.eventId} treatment={treatment} onSource={onSource} onReview={canReview(treatment) ? onReview : undefined} />)}
      </details>}
      {notice && <p className="manual-event-notice" role="status">{notice}</p>}
    </>}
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
