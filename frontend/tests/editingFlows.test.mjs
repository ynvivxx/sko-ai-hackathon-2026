import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'

async function load(path) {
  const source=await readFile(new URL(path,import.meta.url),'utf8')
  return import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(source)).toString('base64'))
}
const {loginDestination}=await load('../src/lib/loginDestination.ts')
const {mergeRecord,mergeEventEdit}=await load('../src/lib/mergeEdits.ts')
const {milkDateInput,readMilkFacts,formatDateTyping}=await load('../src/lib/milkRestrictions.ts')

test('login retains passport, tab, date, preview and fragment but rejects external destinations',()=>{
  const path='/animals?animalId=cow&tab=health&as_of=2026-11-28#history'
  assert.equal(loginDestination(path),path)
  assert.equal(loginDestination('/imports?preview=token'),'/imports?preview=token')
  const operatorPeriod='/operator/analytics?date_from=2021-11-30&date_to=2026-11-30&view=review'
  assert.equal(loginDestination(operatorPeriod),operatorPeriod)
  for (const path of ['https://outside.example','//outside.example','/\\outside.example','/login?next=/login','/unknown','/animals\r\nLocation:x']) assert.equal(loginDestination(path),'/')
})

test('keyboard dates stay whole and serialize in ISO; invalid calendar days are rejected',()=>{
  for(const day of ['10','11','20','29','31']) assert.equal(milkDateInput(day+'.01.2026'),'2026-01-'+day)
  assert.equal(milkDateInput('29.02.2024'),'2024-02-29')
  assert.equal(milkDateInput('2026-11-29'),'2026-11-29')
  for(const date of ['29.02.2026','31.11.2026','2','29.1.2026','00.12.2026']) assert.throws(()=>milkDateInput(date))
  const form=new FormData()
  for(const [key,value] of Object.entries({last_administration_at_date:'29.11.2026',last_administration_at_time:'10:00',last_administration_at_offset:'+05:00'})) form.set(key,value)
  assert.equal(readMilkFacts(form,false).last_administration_at,'2026-11-29T10:00:00+05:00')
})

test('all date fields share automatic separators and retain calendar validation',()=>{
  assert.deepEqual(['2','29','291','2911','29112','29112026'].map(formatDateTyping),
    ['2','29','29.1','29.11','29.11.2','29.11.2026'])
  for(const input of ['29112026','29.11.2026','2026-11-29']) {
    assert.equal(formatDateTyping(input),'29.11.2026')
    assert.equal(milkDateInput(input),'2026-11-29')
  }
  assert.equal(formatDateTyping(''),'')
  assert.equal(formatDateTyping('29.11.202'),'29.11.202')
  assert.equal(milkDateInput('29022024'),'2024-02-29')
  for(const input of ['29022026','31112026','00122026']) assert.throws(()=>milkDateInput(formatDateTyping(input)))
  const form=new FormData()
  form.set('milk_restriction_until_date','04122026')
  form.set('milk_restriction_until_time','12:30')
  form.set('milk_restriction_until_offset','+05:00')
  assert.equal(readMilkFacts(form,false).milk_restriction_until,'2026-12-04T12:30:00+05:00')
})

test('passport merge preserves unrelated corrections and detects competing changes including clearing',()=>{
  const base={name:'Имя',breed:'Порода',mother:'101'}
  const merged=mergeRecord(base,{name:'Новое имя',mother:''},{...base,breed:'Новая порода',mother:'102'})
  assert.equal(merged.values.name,'Новое имя');assert.equal(merged.values.breed,'Новая порода')
  assert.equal(merged.values.mother,'');assert.deepEqual(merged.conflicts,['mother'])
})

test('event reread merges date, identity and only changed metrics without restoring stale remote values',()=>{
  const base={id:'1',animalId:'cow-a',date:'2026-11-27',data:{milk_kg:27.25,fat_pct:4},version:1}
  const latest={...base,animalId:'cow-b',data:{milk_kg:29.25,fat_pct:4},version:2}
  const merged=mergeEventEdit(base,{version:1,note:'Основание',date:'2026-11-28',data:{fat_pct:0}},latest)
  assert.equal(merged.draft.animalId,'cow-b');assert.equal(merged.draft.date,'2026-11-28')
  assert.deepEqual(merged.draft.data,{milk_kg:29.25,fat_pct:0});assert.deepEqual(merged.conflicts,[])
  const conflicting=mergeEventEdit(base,{version:1,note:'Основание',data:{milk_kg:31}},latest)
  assert.deepEqual(conflicting.conflicts,[{key:'data.milk_kg',local:31,remote:29.25}])
})
