import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

async function loadModule(path) {
  const typeScript = await readFile(new URL(path, import.meta.url), 'utf8')
  const javaScript = stripTypeScriptTypes(typeScript)
  return import('data:text/javascript;base64,' + Buffer.from(javaScript).toString('base64'))
}

const { eventPageMatches, maleSexReviewTypes, passportTab, passportTabs } = await loadModule('../src/lib/passportSections.ts')
const { eventFacts, eventFieldLabel, milkValues } = await loadModule('../src/lib/presentation.ts')

test('overview is the default tab and all sections keep their event types', () => {
  assert.equal(passportTab(null).key, 'overview')
  assert.equal(passportTab('unknown').key, 'overview')
  assert.deepEqual(passportTab('milk').types, ['milk_test'])
  assert.deepEqual(passportTab('reproduction').types, ['insemination', 'calving'])
  assert.deepEqual(passportTab('health').types, ['treatment', 'vet_activity'])
  assert.deepEqual(passportTab('movements').types, ['movement', 'exit'])
  assert.deepEqual(passportTab('all').types, [])
})

test('history rejects a page containing events outside the tab', () => {
  const types = passportTab('reproduction').types
  const onePage = { items: [{ type: 'insemination' }, { type: 'calving' }], total: 48 }
  assert.equal(eventPageMatches(onePage, types), true)
  assert.equal(eventPageMatches({ items: [], total: 0 }, types), true)
  assert.equal(eventPageMatches({ ...onePage, items: [...onePage.items, { type: 'milk_test' }] }, types), false)
  assert.equal(eventPageMatches(onePage, ['milk_test']), false)
  assert.equal(eventPageMatches(onePage, []), true)
})

test('a confirmed male omits its inapplicable tabs but keeps the source event types available for review', () => {
  assert.deepEqual(passportTabs(true).map(tab => tab.key), ['overview', 'health', 'movements', 'all'])
  assert.equal(passportTab('milk', true).key, 'overview')
  assert.equal(passportTab('reproduction', true).key, 'overview')
  assert.equal(passportTab('reproduction').key, 'reproduction')
  assert.deepEqual(maleSexReviewTypes, ['milk_test', 'insemination', 'calving'])
})

test('milk keeps zero, leaves normalized missing values blank, and flags invalid input', () => {
  const event = {
    type: 'milk_test',
    data: {
      milk_kg: 999, 'Milk (kg)': 0, 'Fat (%)': 'oops', 'Protein (%)': 11, 'SCC (x1000/ml)': 12.5,
      normalizedNumbers: { 'Milk (kg)': 0, 'Fat (%)': null, protein_percent: null, 'SCC (x1000/ml)': 12.5 },
      numericIssues: [{ field: 'Fat (%)', rawValue: 'oops', message: 'Ожидается конечное число' }],
    },
  }
  const cells = milkValues(event)
  assert.deepEqual(cells.map(({ text }) => text), ['0', 'Требует проверки', 'Не указано', '12,5', 'Не указано'])
  assert.equal(cells[1].issue.rawValue, 'oops')
  assert.equal(cells[2].missing, true)
  assert.deepEqual(eventFacts(event, true).find(([label]) => label === 'Жир'), ['Жир', 'Требует проверки'])
  assert.equal(eventFieldLabel('milk_test', 'Fat (%)'), 'Жир')
  assert.deepEqual(eventFacts(event, true).find(([label]) => label === 'Белок'), ['Белок', 'Не указано'])
})

test('events show recorded results and never create facts from empty fields', () => {
  const insemination = { type: 'insemination', data: { 'Бык': '007', 'Результат УЗИ': 'Сомнительно' } }
  const movement = { type: 'movement', data: { 'Откуда': 'А', 'Куда': 'Б', 'Основание': 'Перевод' } }
  assert.deepEqual(eventFacts(insemination), [['Бык', '007'], ['Результат проверки', 'Сомнительно']])
  assert.deepEqual(eventFacts(movement), [['Из группы', 'А'], ['В группу', 'Б'], ['Основание', 'Перевод']])
})

test('ultrasound dates have one display format and preserve the recorded calendar day', () => {
  const excel = { type: 'insemination', data: { 'Дата УЗИ': '2024-02-22 00:00:00' } }
  const manual = { type: 'insemination', data: { pregnancy_check_date: '2024-02-22' } }
  assert.deepEqual(eventFacts(excel), [['Дата УЗИ', '22.02.2024']])
  assert.deepEqual(eventFacts(manual), [['Дата УЗИ', '22.02.2024']])
  excel.data['Дата УЗИ'] = '2024-02-22T00:00:00+05:00'
  assert.deepEqual(eventFacts(excel), [['Дата УЗИ', '22.02.2024']])
  excel.data['Дата УЗИ'] = '2024-02-30 00:00:00'
  assert.deepEqual(eventFacts(excel), [['Дата УЗИ', '2024-02-30 00:00:00']])
})
