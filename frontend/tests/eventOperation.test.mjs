import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { transformWithOxc } from 'vite'
import test from 'node:test'
import assert from 'node:assert/strict'

async function sourceModule(relative, configure = code => code) {
  const file = new URL(relative, import.meta.url)
  const source = configure(await readFile(file, 'utf8'))
  const { code } = await transformWithOxc(source, fileURLToPath(file))
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const { eventOperation, pendingEventOperation, acknowledgeEventOperation } = await sourceModule('../src/lib/eventOperation.ts')
const payload = {animalId:'animal-1', type:'movement', date:'2022-01-02', to_group:'Group 2'}

test('retry after a lost response retains the same operation key', () => {
  const first = eventOperation(null, payload, () => 'key-1')
  const retried = eventOperation(first, {...payload}, () => { throw new Error('must not generate a new key') })
  assert.equal(retried.key, first.key)
  assert.strictEqual(retried, first)
})

test('payload changes generate a fresh operation', () => {
  const first = eventOperation(null, payload, () => 'key-1')
  for (const changed of [{...payload, animalId:'animal-2'}, {...payload, to_group:'Group 3'}, {...payload, date:'2022-01-03'}]) {
    assert.equal(eventOperation(first, changed, () => 'key-2').key, 'key-2')
  }
})

test('new event after acknowledged success gets a new key even for identical data', () => {
  const first = eventOperation(null, payload, () => 'key-1')
  const afterSuccess = eventOperation(null, payload, () => 'key-2')
  assert.notEqual(first.key, afterSuccess.key)
  assert.equal(eventOperation(first, Object.fromEntries(Object.entries(payload).reverse())).key, first.key)
})

test('reload after a lost response reuses stored key; success releases it for a new fact', () => {
  const values = new Map()
  const storage = {getItem:key => values.get(key) ?? null, setItem:(key,value) => values.set(key,value), removeItem:key => values.delete(key)}
  const first = pendingEventOperation(storage, 'user-1', null, payload, () => 'key-1')
  const afterReload = pendingEventOperation(storage, 'user-1', null, {...payload}, () => 'must-not-be-used')
  assert.equal(afterReload.key, first.key)
  const anotherUser = pendingEventOperation(storage, 'user-2', null, payload, () => 'key-2')
  assert.notEqual(anotherUser.key, first.key)
  acknowledgeEventOperation(storage, 'user-1', afterReload)
  assert.equal(pendingEventOperation(storage, 'user-1', null, payload, () => 'key-3').key, 'key-3')
})

test('failure to persist the operation aborts before a request can be sent', () => {
  const storage = {getItem:() => null, setItem:() => {throw new Error('storage unavailable')}, removeItem:() => {}}
  assert.throws(() => pendingEventOperation(storage, 'user-1', null, payload, () => 'key-1'), /storage unavailable/)
})

// Exercise the real HTTP wrapper with only its Vite config/auth dependencies stubbed.
const api = await sourceModule('../src/lib/api.ts', code => code
  .replace("import { getToken, clearToken } from './auth';", "const getToken = () => 'test-token'; const clearToken = () => {};")
  .replace(/const BASE = [^;]+;/, "const BASE = 'http://test.invalid';"))

test('event HTTP request sends operation key and authentication', async t => {
  let observed
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    observed = {url, options}
    return new Response(JSON.stringify({id:42}), {status:200, headers:{'Content-Type':'application/json'}})
  })
  await api.createEvent(payload, 'operation-42')
  assert.equal(observed.url, 'http://test.invalid/api/events')
  assert.equal(observed.options.headers['Idempotency-Key'], 'operation-42')
  assert.equal(observed.options.headers.Authorization, 'Bearer test-token')
  assert.deepEqual(JSON.parse(observed.options.body), payload)
})

test('legacy event caller may omit the operation key', async t => {
  let headers
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    headers = options.headers
    return new Response(JSON.stringify({id:43}), {status:200})
  })
  await api.createEvent(payload)
  assert.equal(headers['Idempotency-Key'], undefined)
})

test('passport event requests preserve server paging and send comma-separated types only for a combined section', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(new URL(url))
    return new Response(JSON.stringify({items: [], total: 0}), {status: 200})
  })
  const context = {import_id: 'case-import', newest_first: true, limit: 30, offset: 30, as_of: '2022-02-01'}
  await api.getAnimalEvents('animal-1', {...context, event_type: 'milk_test'})
  await api.getAnimalEvents('animal-1', {...context, event_types: ['insemination', 'calving']})
  assert.equal(requests[0].searchParams.get('event_type'), 'milk_test')
  assert.equal(requests[0].searchParams.has('event_types'), false)
  assert.deepEqual(requests[1].searchParams.getAll('event_types'), ['insemination,calving'])
  assert.equal(requests[1].searchParams.has('event_type'), false)
  for (const url of requests) {
    assert.equal(url.pathname, '/api/animals/animal-1/events')
    assert.equal(url.searchParams.get('import_id'), 'case-import')
    assert.equal(url.searchParams.get('newest_first'), 'true')
    assert.equal(url.searchParams.get('limit'), '30')
    assert.equal(url.searchParams.get('offset'), '30')
    assert.equal(url.searchParams.get('as_of'), '2022-02-01')
  }
})

test('manual event actions use the version supplied by the caller and keep history read-only', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([new URL(url), options])
    return new Response(JSON.stringify({event: {id: 51}, revisions: []}), {status: 200})
  })
  await api.correctEvent(51, {version: 7, note: 'Сверка с журналом', data: {milk_kg: 25}})
  await api.cancelEvent(51, {version: 8, note: 'Повторная запись'})
  await api.getEventHistory(51)
  await api.getAnimalEvents('animal-1', {include_cancelled: true, event_type: 'milk_test'})
  assert.equal(calls[0][0].pathname, '/api/events/51')
  assert.equal(calls[0][1].method, 'PATCH')
  assert.equal(calls[0][1].headers['Idempotency-Key'], undefined)
  assert.deepEqual(JSON.parse(calls[0][1].body), {version: 7, note: 'Сверка с журналом', data: {milk_kg: 25}})
  assert.equal(calls[1][0].pathname, '/api/events/51/cancel')
  assert.equal(calls[1][1].method, 'POST')
  assert.deepEqual(JSON.parse(calls[1][1].body), {version: 8, note: 'Повторная запись'})
  assert.equal(calls[2][0].pathname, '/api/events/51/history')
  assert.equal(calls[2][1].body, undefined)
  assert.equal(calls[3][0].searchParams.get('include_cancelled'), 'true')
})

test('a version conflict carries its server code and stays distinct from an event after exit', async t => {
  let calls = 0
  const codes = ['EVENT_VERSION_CONFLICT', 'EVENT_AFTER_EXIT']
  t.mock.method(globalThis, 'fetch', async () => {
    const error = codes[calls++]
    return new Response(JSON.stringify({detail: {error, message: 'Сообщение сервера'}}), {status: 409})
  })
  for (const code of codes) {
    await assert.rejects(api.correctEvent('51', {version: 2, note: 'Проверка', data: {milk_kg: 25}}),
      error => error instanceof api.ApiError && error.status === 409 && error.code === code && error.message === 'Сообщение сервера')
  }
  assert.equal(calls, 2)
})

test('correcting a manual event sends only changed fields and preserves numeric zero', async () => {
  const { currentEventValues, changedEventData } = await sourceModule('../src/lib/eventFields.ts')
  const original = {milk_kg: 24, fat_percent: 4.1, dim: 3, recordWarnings: []}
  const values = currentEventValues('milk_test', original)
  assert.deepEqual(changedEventData('milk_test', original, values), {})
  const changed = {...values, milk_kg: '25', fat_percent: '', dim: '0'}
  assert.deepEqual(changedEventData('milk_test', original, changed), {milk_kg: 25, fat_percent: null, dim: 0})
})

test('mutations require the create permission, an active manual event and a current version', async () => {
  const { canChangeEvent } = await sourceModule('../src/lib/roles.ts')
  const event = { type: 'milk_test', version: 3, recordStatus: 'active', source: {kind: 'manual'} }
  assert.equal(canChangeEvent('operator', event), true)
  assert.equal(canChangeEvent('zootechnician', event), true)
  assert.equal(canChangeEvent('veterinarian', event), false)
  assert.equal(canChangeEvent('veterinarian', {...event, type: 'treatment'}), true)
  assert.equal(canChangeEvent('manager', event), false)
  assert.equal(canChangeEvent('operator', {...event, source: {kind: 'excel'}}), false)
  assert.equal(canChangeEvent('operator', {...event, recordStatus: 'cancelled'}), false)
  assert.equal(canChangeEvent('operator', {...event, version: undefined}), false)
})

test('milk restriction requests encode timezone offsets and send both imported review versions', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([new URL(url), options])
    return new Response('{}', {status: 200})
  })
  await api.getMilkRestrictions({at:'2026-11-28T10:00:00+05:00', status:'needs_review', limit:30, offset:30})
  await api.getAnimalMilkRestrictions('test-animal', {import_id:'case'})
  const facts = {eventVersion:8, reviewVersion:2, treatment_completed:false, last_administration_at:null,
    milk_withhold_days:0, milk_restriction_until:null, withdrawal_note:'Проверка'}
  await api.reviewMilkTreatment(17, facts)
  assert.equal(calls[0][0].pathname, '/api/milk-restrictions')
  assert.equal(calls[0][0].searchParams.get('at'), '2026-11-28T10:00:00+05:00')
  assert.equal(calls[0][0].searchParams.get('offset'), '30')
  assert.equal(calls[1][0].pathname, '/api/animals/test-animal/milk-restrictions')
  assert.equal(calls[1][0].searchParams.get('import_id'), 'case')
  assert.equal(calls[2][0].pathname, '/api/events/17/milk-review')
  assert.equal(calls[2][1].method, 'POST')
  assert.deepEqual(JSON.parse(calls[2][1].body), facts)
})


test('animal actions respect sex and role without assuming unknown sex is female', async () => {
  const { eventTypesForAnimal, sexCategory } = await sourceModule('../src/lib/roles.ts')
  assert.deepEqual(eventTypesForAnimal('operator', 'бычок'), [])
  assert.equal(eventTypesForAnimal('zootechnician', 'бык').includes('calving'), false)
  assert.equal(eventTypesForAnimal('zootechnician', 'корова').includes('calving'), true)
  assert.equal(sexCategory(null), 'unknown')
  assert.deepEqual(eventTypesForAnimal('manager', 'корова'), [])
})


test('lactation request preserves period, cutoff, import scope and server pagination', async t => {
  const calls=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{calls.push([new URL(url),options]);return new Response('{}',{status:200})})
  await api.getLactations('animal-1',{import_id:'case',as_of:'2023-02-01',period_id:'2023-01-01',limit:30,offset:30})
  assert.equal(calls[0][0].pathname,'/api/animals/animal-1/lactations')
  assert.equal(calls[0][0].searchParams.get('period_id'),'2023-01-01')
  assert.equal(calls[0][0].searchParams.get('as_of'),'2023-02-01')
  assert.equal(calls[0][0].searchParams.get('import_id'),'case')
  assert.equal(calls[0][0].searchParams.get('offset'),'30')
})
