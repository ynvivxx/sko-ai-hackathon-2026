import type { EventCorrection, EventItem } from './api'

export function mergeRecord<T extends Record<string, unknown>>(base: T, localChanges: Partial<T>, remote: T) {
  const values = {...remote}
  const conflicts: string[] = []
  for (const [key,value] of Object.entries(localChanges)) {
    const original = base[key] ?? null
    const latest = remote[key] ?? null
    if (Object.is(value ?? null,original)) continue
    if (!Object.is(latest,original) && !Object.is(value ?? null,latest)) conflicts.push(key)
    Object.assign(values,{[key]:value})
  }
  return {values,conflicts}
}

export function applyEventValue(event: EventItem, key: string, value: unknown): EventItem {
  if (key === 'date') return {...event,date:value as string | null}
  if (key === 'animalId') return {...event,animalId:value == null ? undefined : String(value)}
  return {...event,data:{...event.data,[key.slice(5)]:value}}
}

export function mergeEventEdit(base: EventItem, changes: EventCorrection, remote: EventItem) {
  const flatten = (event: EventItem) => ({date:event.date,animalId:event.animalId,
    ...Object.fromEntries(Object.entries(event.data).map(([key,value])=>['data.'+key,value]))}) as Record<string,unknown>
  const patch: Record<string,unknown> = Object.fromEntries(Object.entries(changes.data ?? {}).map(([key,value])=>['data.'+key,value]))
  if (changes.date !== undefined) patch.date=changes.date
  if (changes.animalId !== undefined) patch.animalId=changes.animalId
  const latest=flatten(remote),local={...flatten(base),...patch}
  const merged=mergeRecord(flatten(base),patch,latest)
  let draft=remote
  for (const [key,value] of Object.entries(merged.values)) draft=applyEventValue(draft,key,value)
  return {draft,conflicts:merged.conflicts.map(key=>({key,local:local[key],remote:latest[key]}))}
}
