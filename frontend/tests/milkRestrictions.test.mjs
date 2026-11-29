import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

const typescript = await readFile(new URL('../src/lib/milkRestrictions.ts', import.meta.url), 'utf8')
const { changedMilkFacts, loadMilkPage, readMilkFacts, milkReferenceAt, mergeMilkFacts } =
  await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(typescript)).toString('base64'))

const counts = { restricted: 2, needs_review: 3, no_recorded_restriction: 7 }
const keys = Object.keys(counts)
const all = keys.flatMap(status => Array.from({ length: counts[status] }, (_, index) => ({ id: status + index, status })))
const at = '2026-11-28T12:00:00+05:00'

test('409 reread preserves a local note and accepts a newer waiting period instead of restoring five days', () => {
  const base = { treatment_completed: true, milk_withhold_days: 5, withdrawal_note: 'Исходное основание', last_administration_at: '2026-11-27T10:00:00+05:00', milk_restriction_until: null }
  const result = mergeMilkFacts(base, { ...base, withdrawal_note: 'Моё уточнение' }, { ...base, milk_withhold_days: 9 })
  assert.equal(result.facts.milk_withhold_days, 9)
  assert.equal(result.facts.withdrawal_note, 'Моё уточнение')
  assert.equal(result.facts.milk_restriction_until, null)
  assert.deepEqual(result.conflicts, [])
})

test('concurrent changes of the same fact require explicit choice; zero and clearing remain changes', () => {
  const base = { milk_withhold_days: 5, withdrawal_note: 'Исходное', last_administration_at: null }
  const result = mergeMilkFacts(base, { ...base, milk_withhold_days: 0, withdrawal_note: null }, { ...base, milk_withhold_days: 9 })
  assert.deepEqual(result.conflicts, ['milk_withhold_days'])
  assert.equal(result.facts.milk_withhold_days, 0)
  assert.equal(result.facts.withdrawal_note, null)
  assert.deepEqual(mergeMilkFacts(base, { ...base, milk_withhold_days: 9 }, { ...base, milk_withhold_days: 9 }).conflicts, [])
})

test('equivalent timestamp encodings do not create a false conflict', () => {
  const base = { last_administration_at: '2026-11-27T10:00:00+05:00' }
  const result = mergeMilkFacts(base, { last_administration_at: '2026-11-27T10:00:00.000+05:00' }, { last_administration_at: '2026-11-27T11:00:00+05:00' })
  assert.equal(result.facts.last_administration_at, '2026-11-27T11:00:00+05:00')
  assert.deepEqual(result.conflicts, [])
})

test('passport historical cutoff follows the farm day; today never advances to tonight', () => {
  const now = new Date('2026-11-27T19:01:00Z')
  assert.equal(milkReferenceAt('2026-11-27', now), '2026-11-27T23:59:59.999999+05:00')
  assert.equal(milkReferenceAt('2026-11-28', now), undefined)
  assert.equal(milkReferenceAt(undefined, now), undefined)
})

function makeReader(calls, adjust = page => page) {
  return async params => {
    calls.push(params)
    const items = params.status ? all.filter(row => row.status === params.status) : [...all].reverse()
    return adjust({ items: items.slice(params.offset, params.offset + params.limit), total: items.length, at, counts, importId: 'case', unassignedTreatments: 118 }, params)
  }
}

test('milk list builds a globally prioritized page across server-filtered groups', async () => {
  const calls = []
  const result = await loadMilkPage(makeReader(calls), { offset: 1, limit: 5, search: '1001', include_exited: true })
  assert.deepEqual(result.items.map(row => row.id), ['restricted1', 'needs_review0', 'needs_review1', 'needs_review2', 'no_recorded_restriction0'])
  assert.equal(calls[0].limit, 1)
  assert.deepEqual(calls.slice(1).map(params => [params.status, params.offset, params.limit]), [
    ['restricted', 1, 1], ['needs_review', 0, 3], ['no_recorded_restriction', 0, 1],
  ])
  assert(calls.slice(1).every(request => request.at === at && request.import_id === 'case' && request.search === '1001' && request.include_exited))
  assert.equal(result.unassignedTreatments, 118)
})

test('an explicit milk status uses a single paginated request; inconsistent mixed pages are retried', async () => {
  const calls = []
  const filtered = await loadMilkPage(makeReader(calls), { status: 'needs_review', limit: 2, offset: 2 })
  assert.deepEqual(filtered.items.map(row => row.id), ['needs_review2'])
  assert.equal(calls.length, 1)
  let mismatches = 0
  const mixed = await loadMilkPage(makeReader([], (page, params) => {
    if (params.status === 'restricted' && mismatches++ === 0) return { ...page, total: 10 }
    return page
  }), { limit: 4, offset: 0 })
  assert.equal(mismatches, 2)
  assert.equal(mixed.items.length, 4)
})

test('confirmation retains explicit zero and explicit timezone, and never derives an end date', () => {
  const form = new FormData()
  for (const [key, value] of Object.entries({
    treatment_completed: 'yes', milk_withhold_days: '0', withdrawal_note: 'По записи ветврача',
    last_administration_at_date: '2026-11-27', last_administration_at_time: '13:45', last_administration_at_offset: '+05:00',
  })) form.set(key, value)
  const facts = readMilkFacts(form, true)
  assert.deepEqual(facts, {
    treatment_completed: true, milk_withhold_days: 0, withdrawal_note: 'По записи ветврача',
    last_administration_at: '2026-11-27T13:45:00+05:00', milk_restriction_until: null,
  })
  assert.deepEqual(changedMilkFacts({ ...facts, last_administration_at: '2026-11-27T13:45:00.000000+05:00' }, facts), {})
  form.delete('last_administration_at_offset')
  assert.throws(() => readMilkFacts(form, true), /часовой пояс/)
})

test('continuing treatment with a blank period keeps both the period and the end unknown', () => {
  const form = new FormData()
  form.set('treatment_completed', 'no')
  form.set('withdrawal_note', 'Лечение продолжается')
  const facts = readMilkFacts(form, true)
  assert.equal(facts.treatment_completed, false)
  assert.equal(facts.milk_withhold_days, null)
  assert.equal(facts.milk_restriction_until, null)
})
