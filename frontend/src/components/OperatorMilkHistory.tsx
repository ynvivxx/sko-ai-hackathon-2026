import { useQuery } from '@tanstack/react-query'
import { Activity } from 'lucide-react'
import { Link } from 'react-router-dom'
import { getLactations, type EventItem } from '../lib/api'
import { describeOperatorMilkHistory, loadOperatorLactation, operatorRefreshOptions, type MilkPoint } from '../lib/operatorAnalytics'
import { dateLabel } from '../lib/presentation'
import RequestFeedback from './RequestFeedback'

const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })
const number = (value: number) => format.format(value)
const delta = (value: number) => value > 0 ? '+' + number(value) : number(value)
const metricLabels = {
  milk: { name: 'Надой', unit: 'кг' },
  scc: { name: 'Соматические клетки', unit: 'тыс./мл' },
}

function MeasurementChart({ points, metric }: { points: MilkPoint[]; metric: keyof typeof metricLabels }) {
  const { name, unit } = metricLabels[metric]
  const max = Math.max(1, ...points.map(point => point[metric].value ?? 0))
  return <figure className={'operator-chart operator-chart--' + metric} aria-label={name + ', ' + unit}>
    <figcaption>{name} <span>{unit}</span></figcaption>
    <ol className="operator-chart-grid" style={{ gridTemplateColumns: 'repeat(' + points.length + ', minmax(4.15rem, 1fr))' }}>
      {points.map(point => {
        const result = point[metric]
        const display = result.value === null
          ? point.duplicate || result.status === 'invalid' ? 'Сверить' : 'Нет данных'
          : number(result.value)
        return <li className="operator-chart-cell" key={point.date}>
          <span className={result.value === null ? 'operator-chart-missing' : 'mono'}>{display}</span>
          <div className="operator-chart-scale" aria-hidden="true">
            {result.value !== null && <i style={{ height: (result.value / max * 100) + '%' }} />}
          </div>
          <time dateTime={point.date}>{dateLabel(point.date)}</time>
        </li>
      })}
    </ol>
  </figure>
}

export default function OperatorMilkHistory({ animalId, importId, asOf, period, back, onSource, onHistory }: {
  animalId: string
  importId: string
  asOf: string
  period: string
  back?: string
  onSource: (id: string) => void
  onHistory: (event: EventItem) => void
}) {
  const query = useQuery({
    ...operatorRefreshOptions,
    queryKey: ['animal-events', animalId, 'operator-milk-trend', importId, asOf, period],
    queryFn: () => loadOperatorLactation(offset => getLactations(animalId, {
      import_id: importId, as_of: asOf, period_id: period, offset, limit: 200,
    })),
    select: response => describeOperatorMilkHistory(response.items, response.selectedPeriodId, response.asOfDate),
  })
  const data = query.data
  const { milk, scc } = data ?? {}
  const combined = milk && scc?.previous && milk.latest.date === scc.latest.date
    && milk.difference !== null && milk.difference < 0 && scc.latest.value > scc.previous.value
  const issueMessages = data ? [
    data.issues.duplicateDates ? 'Даты с несколькими записями · ' + data.issues.duplicateDates : '',
    data.issues.invalidMilk ? 'Некорректный надой · ' + data.issues.invalidMilk : '',
    data.issues.invalidScc ? 'Некорректные соматические клетки · ' + data.issues.invalidScc : '',
    data.issues.ambiguous ? 'Записи без однозначного периода или даты · ' + data.issues.ambiguous : '',
  ].filter(Boolean) : []

  return <section className="operator-trend" aria-labelledby="operator-milk-title">
    <div className="operator-trend-heading">
      <div><h3 id="operator-milk-title"><Activity size={18} aria-hidden="true" /> Динамика контрольных доек</h3><p>На {dateLabel(asOf)} · UTC+5</p></div>
      <div className="operator-trend-links">
        {back && <Link className="text-action" to={back}>К контролю</Link>}
        <a className="text-action" href="#milk-test-history">Посмотреть историю</a>
      </div>
    </div>
    {query.isPending && <p role="status">Загрузка динамики…</p>}
    {query.isError && <RequestFeedback message={data ? 'Не удалось обновить динамику. Показаны последние полученные данные.' : 'Не удалось загрузить динамику.'}
      error={query.error} onRetry={() => void query.refetch()} />}
    {data && <>
      {combined && <p className="operator-observation"><strong>Проверьте показатели молока</strong> · {dateLabel(milk.latest.date)} надой ниже медианы, а соматические клетки выше предыдущего замера.</p>}
      <div className="operator-metrics">
        <section>
          <h4>Последний пригодный надой</h4>
          {milk ? <>
            <p><strong className="mono">{number(milk.latest.value)} кг</strong><time dateTime={milk.latest.date}>{dateLabel(milk.latest.date)}</time></p>
            {milk.median !== null && milk.difference !== null
              ? <p className="operator-metric-note">Медиана {number(milk.median)} кг · разница {delta(milk.difference)} кг{milk.percent !== null && ' (' + delta(milk.percent) + ' %)'}.</p>
              : <p className="operator-metric-note">Для медианы нужно минимум {milk.minimumReadings} предыдущих замера выбранной лактации. Есть {milk.base.length}.</p>}
          </> : <p className="operator-metric-note">Нет пригодного замера в выбранном периоде.</p>}
        </section>
        <section>
          <h4>Последний пригодный замер соматических клеток</h4>
          {scc ? <>
            <p><strong className="mono">{number(scc.latest.value)} тыс./мл</strong><time dateTime={scc.latest.date}>{dateLabel(scc.latest.date)}</time></p>
            {scc.previous
              ? <p className="operator-metric-note">Предыдущий · {number(scc.previous.value)} тыс./мл, {dateLabel(scc.previous.date)}.</p>
              : <p className="operator-metric-note">Предыдущего пригодного замера нет.</p>}
          </> : <p className="operator-metric-note">Нет пригодного замера в выбранном периоде.</p>}
        </section>
      </div>
      {data.chart.length > 0 && <div className="operator-chart-scroll" role="region" aria-label="Графики контрольных доек" tabIndex={0}>
        <MeasurementChart points={data.chart} metric="milk" />
        <MeasurementChart points={data.chart} metric="scc" />
      </div>}
      {(data.chart.length > 0 || issueMessages.length > 0 || !!milk?.base.length) && <details className="disclosure operator-chart-details">
        <summary>Почему и исходные записи</summary>
        {!!milk?.base.length && <p>Предыдущие сопоставимые дойки: {milk.base.map(point => dateLabel(point.date) + ' · ' + number(point.value) + ' кг').join('; ')}.</p>}
        {issueMessages.length > 0 && <ul>{issueMessages.map(message => <li key={message}>{message}</li>)}</ul>}
        {data.chart.length > 0 && <ul className="operator-chart-sources">{data.chart.flatMap(point => point.events.map(event => {
          const row = event.source?.sourceRowId
          return <li key={event.id}><time dateTime={point.date}>{dateLabel(point.date)}</time>
            {row != null
              ? <button className="text-action" type="button" onClick={() => onSource(String(row))}>Открыть замер из Excel</button>
              : event.source?.kind === 'manual'
                ? <button className="text-action" type="button" onClick={() => onHistory(event)}>История ручного замера</button>
                : <span>Источник не указан</span>}
          </li>
        }))}</ul>}
      </details>}
    </>}
  </section>
}
