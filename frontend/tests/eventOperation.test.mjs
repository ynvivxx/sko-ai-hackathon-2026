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
  const context = {import_id: 'case-import', newest_first: true, limit: 30, offset: 30}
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
  }
})
