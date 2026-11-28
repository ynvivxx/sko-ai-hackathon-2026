import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

async function sourceModule(relative, configure = code => code) {
  const code = configure(stripTypeScriptTypes(await readFile(new URL(relative, import.meta.url), 'utf8'), {mode:'transform'}))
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
