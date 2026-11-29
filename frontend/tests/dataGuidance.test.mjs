import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

const source = await readFile(new URL('../src/lib/dataGuidance.ts',import.meta.url),'utf8')
const {missingGuidance,missingSummary,problemGuidance,milkGuidance,oldImportGuidance,unassignedTreatmentGuidance} =
  await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'))

test('a missing registry group is informational when current group is already known', () => {
  const guidance=missingGuidance(['GROUP'],'Молодняк')
  assert.equal(guidance.level,'info')
  assert.match(guidance.meaning,/Молодняк/)
  assert.match(guidance.next,/повторно не требуется/)
})

test('an unknown group explains applicability to bulls and the responsible role', () => {
  for (const group of [null,'Не указана','']) {
    const guidance=missingGuidance(['GROUP'],group)
    assert.equal(guidance.level,'review')
    assert.match(guidance.meaning,/включая бычков/)
    assert.equal(guidance.owner,'Зоотехник')
  }
  assert.equal(missingSummary(['GROUP','MOTHER']),'группа, мать')
})

test('historical unknown group does not masquerade as a known group or demand a present-day correction', () => {
  const guidance=missingGuidance(['GROUP'],'Нет данных на эту дату')
  assert.equal(guidance.level,'info')
  assert.match(guidance.next,/не подтверждает группу в прошлом/)
  assert.doesNotMatch(guidance.meaning,/уже показана/)
})

test('missing identity does not promise editing an unavailable INJ field', () => {
  const guidance=missingGuidance(['INJ'])
  assert.match(guidance.next,/исходном реестре с повторным импортом/)
  assert.match(guidance.next,/Не назначайте ИНЖ наугад/)
})

test('uncertainty never becomes a milk clearance', () => {
  assert.match(milkGuidance('needs_review').meaning,/не разрешение/)
  assert.match(milkGuidance('no_recorded_restriction').meaning,/не подтверждение безопасности/)
  assert.equal(milkGuidance('no_recorded_restriction').level,'info')
})

test('all supported data warnings explain consequence, next step and owner', () => {
  const notices = ['AMBIGUOUS_REFERENCE','SHARED_INVENTORY_NUMBER','IDENTITY_CONFLICT','INJ_INVENTORY_MISMATCH',
    'UNRESOLVED_REFERENCE','MANUAL_RESOLUTION_TRANSFER_AMBIGUOUS','INVALID_NUMBER','CONTRADICTING_REGISTRY_DATA','UNKNOWN_CODE'].map(problemGuidance)
  notices.push(oldImportGuidance,unassignedTreatmentGuidance,...['restricted','needs_review','no_recorded_restriction'].map(milkGuidance))
  for (const notice of notices) for (const key of ['title','meaning','next','owner']) assert.ok(notice[key].trim(),key)
  assert.match(problemGuidance('INVALID_NUMBER').next,/Перепривязка число не исправляет/)
  assert.match(problemGuidance('UNRESOLVED_REFERENCE').meaning,/не доказывает ошибку/)
})
