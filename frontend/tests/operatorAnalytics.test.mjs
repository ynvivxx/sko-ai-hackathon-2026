import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

const source = await readFile(new URL('../src/lib/operatorAnalytics.ts', import.meta.url), 'utf8')
const { describeOperatorMilkHistory, loadOperatorLactation, operatorControlReturn, operatorPassportUrl, currentOperatorRegistryUrl, resetOperatorRegistryPage, operatorPeriodPresets, recentOperatorPeriod } =
  await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(source)).toString('base64'))
const period = '2026-06-01'
const asOf = '2026-11-30'

function measurement(day, milkKg, scc, overrides = {}) {
  const event = {
    id: day, date: day, type: 'milk_test', recordStatus: 'active', resolutionStatus: 'resolved',
    data: { scc },
    ...overrides.event,
  }
  return { milkKg, metricStatus: 'valid', calculatedDim: (Date.parse(day) - Date.parse(period)) / 86400000, reason: null, ...overrides, event }
}

test('latest decline and SCC rise use dated history and exclude the latest point from the median', () => {
  const recent = measurement('2026-11-28', 22, null, { event: {
    data: { 'SCC (x1000/ml)': '420', normalizedNumbers: { 'SCC (x1000/ml)': 420 } },
  } })
  const items = [
    measurement('2026-07-01', 24, 170), measurement('2026-08-01', 28, 170),
    measurement('2026-09-01', 30, 190), measurement('2026-10-01', 28, 160), recent,
  ]
  const analysis = describeOperatorMilkHistory(items, period, asOf)
  assert.deepEqual(analysis.chart.map(point => point.date), items.map(item => item.event.date))
  assert.equal(analysis.milk.latest.value, 22)
  assert.equal(analysis.milk.base.length, 4)
  assert.equal(analysis.milk.median, 28)
  assert.equal(analysis.milk.difference, -6)
  assert.equal(analysis.scc.latest.value, 420)
  assert.equal(analysis.scc.previous.value, 160)
})

test('explicit zero is preserved and a zero baseline does not produce a percentage', () => {
  const items = ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01'].map(day => measurement(day, 0, 0))
  const analysis = describeOperatorMilkHistory(items, period, asOf)
  assert.equal(analysis.milk.latest.value, 0)
  assert.equal(analysis.milk.median, 0)
  assert.equal(analysis.milk.difference, 0)
  assert.equal(analysis.milk.percent, null)
  assert.equal(analysis.scc.latest.value, 0)
})

test('gaps and duplicate dates remain visible without leaking excluded records into comparisons', () => {
  const items = [
    measurement('2026-08-01', 18, 105),
    measurement('2026-09-01', 21, 210),
    measurement('2026-09-01', 22, 211, { event: { id: 'duplicate' } }),
    measurement('2026-10-01', null, null, { metricStatus: 'invalid', event: {
      data: { scc: 'ошибка', normalizedNumbers: { scc: null }, numericIssues: [{ field: 'scc' }] },
    } }),
    measurement('2026-10-28', 19, null),
    measurement('2026-11-28', 40, 40, { event: { recordStatus: 'cancelled' } }),
    measurement('2026-11-29', 90, 40, { event: { resolutionStatus: 'unresolved' } }),
    measurement('2026-05-01', 90, 40),
    measurement('2026-12-01', 90, 40),
  ]
  const analysis = describeOperatorMilkHistory(items, period, asOf)
  assert.equal(analysis.milk.latest.date, '2026-10-28')
  assert.equal(analysis.milk.median, null)
  assert.equal(analysis.scc.latest.date, '2026-08-01')
  assert.equal(analysis.chart[1].duplicate, true)
  assert.deepEqual(analysis.chart[2].milk, { value: null, status: 'invalid' })
  assert.deepEqual(analysis.chart[3].scc, { value: null, status: 'missing' })
  assert.deepEqual(analysis.issues, { ambiguous: 0, duplicateDates: 1, invalidMilk: 1, invalidScc: 1 })
})

test('historical and unassigned views do not borrow values from a later date or a different period', () => {
  const items = [
    measurement('2026-08-01', 18, 100, { reason: 'DIM_MISMATCH' }),
    measurement('2026-09-01', 23, 180),
    measurement('2026-10-01', 19, 350),
    measurement('2026-11-31', 10, 900),
  ]
  const prior = describeOperatorMilkHistory(items, period, '2026-09-30')
  assert.deepEqual(prior.chart.map(point => point.date), ['2026-09-01'])
  assert.equal(prior.issues.ambiguous, 2)
  const unassigned = describeOperatorMilkHistory(items, 'unassigned', asOf)
  assert.deepEqual(unassigned.chart, [])
  assert.equal(unassigned.milk, null)
})

test('the lactation loader includes the next page and refuses changing or overlapping pages', async () => {
  const items = [measurement('2026-11-01', 20, 340), measurement('2026-10-01', 28, 160)]
  const offsets = []
  const page = offset => ({
    animalId: 'a', importId: 'current', asOfDate: asOf, selectedPeriodId: period,
    offset, total: 2, items: [items[offset]],
  })
  const result = await loadOperatorLactation(async offset => { offsets.push(offset); return page(offset) })
  assert.deepEqual(offsets, [0, 1])
  assert.deepEqual(result.items, items)
  await assert.rejects(loadOperatorLactation(async offset => offset ? { ...page(offset), items: [items[0]] } : page(offset)), /Повторите загрузку/)
  await assert.rejects(loadOperatorLactation(async offset => offset ? { ...page(offset), importId: 'new' } : page(offset)), /Повторите загрузку/)
})

test('the return target restores the search, page, cutoff and selected animal on a fixed local path', () => {
  assert.equal(operatorControlReturn(null), undefined)
  const destination = new URL(operatorControlReturn('view=registry&search=701&offset=30&as_of=2026-11-28&import_id=one&animalId=a&next=https://example.org'), 'https://test.local')
  assert.equal(destination.pathname, '/operator/analytics')
  assert.deepEqual(Object.fromEntries(destination.searchParams), {
    view: 'registry', search: '701', offset: '30', as_of: '2026-11-28', import_id: 'one', animalId: 'a',
  })
})

test('opening and returning from a live passport only keeps an explicitly requested date or import', () => {
  const live = new URL(operatorPassportUrl(new URLSearchParams('view=registry&search=701&offset=30'), 'a', 'milk'), 'https://test.local')
  assert.deepEqual(Object.fromEntries(live.searchParams), {
    animalId: 'a', tab: 'milk', control: 'view=registry&search=701&offset=30&animalId=a',
  })
  const historical = new URL(operatorPassportUrl(new URLSearchParams('as_of=2026-11-27&import_id=one&offset=30'), 'a', 'health'), 'https://test.local')
  assert.equal(historical.searchParams.get('as_of'), '2026-11-27')
  assert.equal(historical.searchParams.get('import_id'), 'one')
  const back = new URL(operatorControlReturn(historical.searchParams.get('control')), historical)
  assert.deepEqual(Object.fromEntries(back.searchParams), { offset: '30', as_of: '2026-11-27', import_id: 'one', animalId: 'a' })
})

test('moving to the active registry keeps the date and search while discarding the old selection and pages', () => {
  const params = new URLSearchParams('view=registry&search=701&as_of=2026-11-27&import_id=one&offset=30&event_offset=60&animalId=a&tab=milk&lactation=2026-01-01&lactation_offset=30&history=all&control=import_id%3Done')
  const destination = new URL(currentOperatorRegistryUrl('/operator/analytics', params), 'https://test.local')
  assert.deepEqual(Object.fromEntries(destination.searchParams), { view: 'registry', search: '701', as_of: '2026-11-27' })
  assert.equal(resetOperatorRegistryPage(params).get('import_id'), 'one')
  const missing = new URL(operatorControlReturn('view=registry&search=701&as_of=2026-11-27&import_id=one&offset=30&animalId=a', true), 'https://test.local')
  assert.deepEqual(Object.fromEntries(missing.searchParams), { view: 'registry', search: '701', as_of: '2026-11-27', import_id: 'one' })
  assert.equal(params.get('offset'), '30')
})

test('recent calendar ranges include seven days for a week and clamp missing month and leap dates', () => {
  const [week, month, quarter, year, fiveYears] = operatorPeriodPresets
  const instant = new Date('2024-03-30T20:05:00Z')
  assert.deepEqual(recentOperatorPeriod(week, instant), { from: '2024-03-25', to: '2024-03-31' })
  assert.deepEqual(recentOperatorPeriod(month, instant), { from: '2024-02-29', to: '2024-03-31' })
  assert.deepEqual(recentOperatorPeriod(quarter, instant), { from: '2023-12-31', to: '2024-03-31' })
  const leapDay = new Date('2024-02-29T10:00:00Z')
  assert.deepEqual(recentOperatorPeriod(year, leapDay), { from: '2023-02-28', to: '2024-02-29' })
  assert.deepEqual(recentOperatorPeriod(fiveYears, leapDay), { from: '2019-02-28', to: '2024-02-29' })
})

test('a period survives the passport return and opens an expired restriction at its recorded overlap', () => {
  const params = new URLSearchParams('date_from=2022-01-07&date_to=2022-02-01&import_id=one&offset=30')
  const historical = new URL(operatorPassportUrl(params, 'a', 'health', '2022-01-07T00:00:00+05:00'), 'https://test.local')
  assert.equal(historical.searchParams.get('as_of'), '2022-01-07')
  assert.equal(historical.searchParams.get('milk_at'), '2022-01-07T00:00:00+05:00')
  const back = new URL(operatorControlReturn(historical.searchParams.get('control')), historical)
  assert.deepEqual(Object.fromEntries(back.searchParams), {
    offset: '30', date_from: '2022-01-07', date_to: '2022-02-01', import_id: 'one', animalId: 'a',
  })
  const milk = new URL(operatorPassportUrl(params, 'a', 'milk'), historical)
  assert.equal(milk.searchParams.get('as_of'), '2022-02-01')
  assert.equal(milk.searchParams.has('milk_at'), false)
})
