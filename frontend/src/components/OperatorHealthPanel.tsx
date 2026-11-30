import { useEffect, useState, type CSSProperties } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { getOperatorHealthTrend, type OperatorHealthMetric, type OperatorHealthPoint, type OperatorHealthTrend } from '../lib/api'
import { formatMilkTime, MILK_END_UNKNOWN } from '../lib/milkRestrictions'
import { animalChoiceLabel, dateLabel, NOT_SPECIFIED } from '../lib/presentation'
import { currentOperatorRegistryUrl, OPERATOR_ANALYTICS_PATH, operatorListUrl, operatorPassportUrl, operatorRefreshOptions } from '../lib/operatorAnalytics'
import OperatorRefresh from './OperatorRefresh'
import OperatorRegistryStatus, { OPERATOR_ACTIVE_REGISTRY_KEY } from './OperatorRegistryStatus'
import RequestFeedback from './RequestFeedback'

const periods = [7, 14, 21, 30]
const metrics: Record<OperatorHealthMetric, string> = {
  treatments: 'Лечения',
  restrictions: 'Ограничения по молоку',
}
const reasons: Record<string, string> = {
  TREATMENT_ONGOING: 'Лечение продолжается',
  confirmed_last_administration_plus_recorded_period: 'Период ожидания после введения',
  veterinarian_recorded_end: 'Срок подтверждён ветврачом',
}
const count = new Intl.NumberFormat('ru-RU')
const pageSize = 20

function dateRange(from: string, to: string) {
  return from === to ? dateLabel(to) : dateLabel(from) + ' — ' + dateLabel(to)
}

function HealthChart({ points, metric, selected, onSelect }: {
  points: OperatorHealthPoint[]
  metric: OperatorHealthMetric
  selected?: string
  onSelect: (day: string) => void
}) {
  const [inspected, setInspected] = useState<string>()
  const highlighted = points.find(point => point.date === inspected) ?? points.find(point => point.date === selected)
  const step = Math.max(1, Math.ceil(Math.max(...points.map(point => point[metric])) / 4))
  const ceiling = step * 4
  const bars = metric === 'treatments'

  return <figure className="health-chart" aria-label={metrics[metric] + ' по дням'}>
    <figcaption>
      <span>Животных в день</span>
      <span>{highlighted ? dateLabel(highlighted.date) + ' · ' + count.format(highlighted[metric]) : 'Выберите день для подробностей'}</span>
    </figcaption>
    <div className="health-chart-scroll">
      <div className="health-chart-plot" style={{ '--health-days': points.length } as CSSProperties}>
        <div className="health-chart-axis" aria-hidden="true">
          {[4, 3, 2, 1, 0].map(tick => <span key={tick}>{count.format(step * tick)}</span>)}
        </div>
        <div className="health-chart-days" onMouseLeave={() => setInspected(undefined)}>
          {points.map((point, i) => {
            const level = point[metric] / ceiling * 100
            const next = points[i + 1]?.[metric]
            const tick = points.length <= 7 || i % 7 === 0 || i === points.length - 1
            return <button type="button" className="health-chart-day" key={point.date}
              aria-label={dateLabel(point.date) + ' · животных ' + count.format(point[metric])}
              aria-pressed={selected === point.date} onMouseEnter={() => setInspected(point.date)}
              onFocus={() => setInspected(point.date)} onBlur={() => setInspected(undefined)}
              onClick={() => onSelect(point.date)}>
              <span className="health-chart-area" style={{ '--health-level': level + '%' } as CSSProperties} aria-hidden="true">
                <span className={bars ? 'health-chart-bar' : 'health-chart-dot'} />
                {!bars && next !== undefined && <span className="health-chart-segment"
                  style={{ '--health-next': next / ceiling * 100 + '%' } as CSSProperties} />}
              </span>
              <time dateTime={point.date} aria-hidden="true">
                {tick ? dateLabel(point.date).slice(0, 5) : ''}
              </time>
            </button>
          })}
        </div>
      </div>
    </div>
  </figure>
}

function HealthDetails({ data, metric, params, changePage }: {
  data: NonNullable<OperatorHealthTrend['details']>
  metric: OperatorHealthMetric
  params: URLSearchParams
  changePage: (offset: number) => void
}) {
  const restrictions = metric === 'restrictions'
  return <>
    <div className="health-details-summary">
      <p>{dateRange(data.from, data.to)} · <strong>{count.format(data.total)}</strong> животных</p>
      {(data.needsReview > 0 || data.unassignedTreatments > 0) && <p>
        {[
          data.needsReview > 0 && 'Животных с лечением к уточнению: ' + count.format(data.needsReview),
          data.unassignedTreatments > 0 && 'Лечений без привязки: ' + count.format(data.unassignedTreatments),
        ].filter(Boolean).join(' · ')}
      </p>}
      {!!data.reasons.length && <dl className="health-reasons" aria-label="Основания ограничений">
        {data.reasons.map(row => <div key={row.code}><dt>{reasons[row.code] ?? 'Другое зафиксированное основание'}</dt>
          <dd>{count.format(row.count)}</dd></div>)}
      </dl>}
      {data.reasons.length > 1 && <p className="text-sm text-text-secondary">У животного может быть несколько оснований.</p>}
    </div>
    {data.items.length ? <div className="passport-table-scroll" role="region" aria-label="Животные в выбранном периоде" tabIndex={0}>
      <table className="tbl health-details-table">
        <thead><tr><th scope="col">Животное</th><th scope="col">{restrictions ? 'Основание и срок' : 'Лечения в журнале'}</th>
          <th scope="col"><span className="sr-only">Переход</span></th></tr></thead>
        <tbody>{data.items.map(({ animal, records }) => <tr key={animal.id}>
          <th scope="row">{animalChoiceLabel(animal)}</th>
          <td><ul>{records.map(record => <li key={record.eventId}>
            {restrictions ? <>
              <p>{reasons[record.calculationMethod ?? record.reason] ?? NOT_SPECIFIED} · {record.until ? 'до ' + formatMilkTime(record.until) : MILK_END_UNKNOWN}</p>
              {record.basis && <p className="text-sm text-text-secondary">{record.basis}</p>}
            </> : <p>{dateLabel(record.date)} · {record.diagnosis || record.drug || 'Лечение зарегистрировано'}</p>}
          </li>)}</ul></td>
          <td><Link className="text-action" to={operatorPassportUrl(params, animal.id, 'health', records[0]?.restrictionAt, data.to)}
            aria-label={'Открыть паспорт ' + animalChoiceLabel(animal)}>Открыть паспорт</Link></td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="section-note">В выбранный период записей нет.</p>}
    {data.total > data.limit && <div className="pager">
      <span>{count.format(data.offset + 1)}–{count.format(Math.min(data.offset + data.limit, data.total))} из {count.format(data.total)}</span>
      <div>
        <button type="button" className="btn-secondary" disabled={!data.offset} onClick={() => changePage(Math.max(0, data.offset - data.limit))}>Назад</button>
        <button type="button" className="btn-secondary" disabled={data.offset + data.limit >= data.total} onClick={() => changePage(data.offset + data.limit)}>Далее</button>
      </div>
    </div>}
  </>
}

export default function OperatorHealthPanel() {
  const [params, setParams] = useSearchParams()
  const queryClient = useQueryClient()
  const metric = params.get('metric') === 'restrictions' ? 'restrictions' : 'treatments'
  const requestedDays = Number(params.get('days'))
  const days = periods.includes(requestedDays) ? requestedDays : 7
  const asOf = params.get('as_of') || undefined
  const importId = params.get('import_id') || undefined
  const day = params.get('day') || undefined
  const open = !!day || params.get('details') === 'period'
  const rawOffset = Number(params.get('detail_offset'))
  const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0
  const chartKey = ['milk-restrictions', 'operator-health', days, asOf, importId] as const
  const query = useQuery({
    ...operatorRefreshOptions,
    queryKey: [...chartKey, open ? metric : undefined, day, open ? offset : 0],
    queryFn: () => getOperatorHealthTrend({
      days, as_of: asOf, import_id: importId, day, metric: open ? metric : undefined,
      offset: open ? offset : undefined, limit: pageSize,
    }),
    placeholderData: (previous, lastQuery) => chartKey.every((value, i) => value === lastQuery?.queryKey[i]) ? previous : undefined,
  })
  const result = query.data
  const details = open && !query.isPlaceholderData ? result?.details : undefined
  const detailTotal = details?.total
  useEffect(() => {
    if (detailTotal === undefined || offset === 0 || offset < detailTotal) return
    const next = new URLSearchParams(params)
    const lastPage = Math.max(0, Math.floor((detailTotal - 1) / pageSize) * pageSize)
    if (lastPage) next.set('detail_offset', String(lastPage))
    else next.delete('detail_offset')
    setParams(next, { replace: true })
  }, [detailTotal, offset, params, setParams])

  function update(values: Record<string, string | undefined>) {
    const next = new URLSearchParams(params)
    next.delete('detail_offset')
    next.delete('animalId')
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value)
      else next.delete(key)
    }
    setParams(next)
  }

  function refresh() {
    void query.refetch({ cancelRefetch: false })
    if (importId) void queryClient.refetchQueries({ queryKey: OPERATOR_ACTIVE_REGISTRY_KEY, type: 'active' }, { cancelRefetch: false })
  }

  return <div className="dashboard operator-control">
    <header className="page-heading operator-control-heading">
      <h1>На контроле</h1>
      <div className="operator-read-controls">
        <OperatorRegistryStatus pinnedImport={importId} currentUrl={currentOperatorRegistryUrl(OPERATOR_ANALYTICS_PATH, params)} />
        <OperatorRefresh updatedAt={query.isPlaceholderData ? 0 : query.dataUpdatedAt} refreshing={query.isFetching} onRefresh={refresh} />
      </div>
    </header>

    <section className="panel health-panel" aria-labelledby="health-trend-title">
      <div className="health-panel-header">
        <div><h2 id="health-trend-title">Динамика по дням</h2>
          {result && <p>{dateRange(result.from, result.to)} · UTC+5</p>}
        </div>
        <div className="health-panel-actions">
          <Link className="btn-primary" to={operatorListUrl(params, 'restricted')}>Действующие ограничения</Link>
          <Link className="text-action" to={operatorListUrl(params, 'attention')}>Все случаи и реестр</Link>
        </div>
      </div>
      <div className="health-toolbar">
        <div className="operator-views" role="group" aria-label="Показатель графика">
          {Object.entries(metrics).map(([value, label]) => <button type="button" key={value} className="operator-view-button"
            aria-pressed={value === metric} onClick={() => update({ metric: value === 'treatments' ? undefined : value })}>{label}</button>)}
        </div>
        <div className="operator-period-presets" role="group" aria-label="Период графика">
          {periods.map(period => <button type="button" key={period} aria-pressed={period === days}
            onClick={() => update({ days: period === 7 ? undefined : String(period), day: undefined, details: open ? 'period' : undefined })}>{period === 21 ? '21 день' : period + ' дней'}</button>)}
        </div>
        {asOf && <button type="button" className="text-action" onClick={() => update({ as_of: undefined, day: undefined, details: undefined })}>На сегодня</button>}
      </div>

      {query.isPending && <p role="status">Загружаем динамику…</p>}
      {query.error && <RequestFeedback message={result ? 'Не удалось обновить данные.' : 'Не удалось загрузить динамику.'} error={query.error} onRetry={refresh} />}
      {result && !result.importId && <p>Реестр ещё не загружен.</p>}
      {result?.importId && <>
        <p className="health-metric-caption">{metric === 'treatments'
          ? 'Животные с записью о лечении в журнале на каждый день.'
          : 'Животные, у которых ограничение действовало хотя бы часть дня.'}</p>
        <HealthChart points={result.points} metric={metric} selected={day}
          onSelect={value => update({ day: value, details: undefined })} />
        <button type="button" className="btn-secondary health-more" aria-expanded={open} aria-controls="health-trend-details"
          onClick={() => update({ day: undefined, details: open && !day ? undefined : 'period' })}>
          {open && !day ? 'Скрыть подробности' : 'Подробнее за период'}
        </button>
      </>}
    </section>
    {open && <section className="panel health-details" id="health-trend-details" aria-labelledby="health-details-title">
      <div className="panel-heading">
        <h2 id="health-details-title">{metrics[metric]} · {day ? dateLabel(day) : 'за период'}</h2>
        <button type="button" className="btn-secondary" onClick={() => update({ day: undefined, details: undefined })}>Закрыть</button>
      </div>
      {details && !day && result && <dl className="health-reasons health-detail-totals" aria-label="Итоги на дату среза и за период">
        <div><dt>Лечения за {dateLabel(result.to)}</dt><dd>{count.format(result.points.at(-1)?.treatments ?? 0)}</dd></div>
        <div><dt>Действуют на дату среза</dt><dd>{count.format(result.activeAtCutoff)}</dd></div>
        <div><dt>Затронуто ограничениями за период</dt><dd>{count.format(result.totals.restrictions)}</dd></div>
      </dl>}
      {details ? <HealthDetails data={details} metric={metric} params={params}
        changePage={value => update({ detail_offset: value ? String(value) : undefined })} />
        : query.isFetching && <p className="section-note" role="status">Загружаем список животных…</p>}
    </section>}
  </div>
}
