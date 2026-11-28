import { MILK_LABELS } from '../lib/milkRestrictions'
import type { MilkRestrictionStatus } from '../lib/api'

export default function MilkStatusBadge({ status }: { status: MilkRestrictionStatus }) {
  const tone = status === 'restricted' ? 'badge-err' : status === 'needs_review' ? 'badge-warn' : 'badge-neutral'
  return <span className={tone}>{MILK_LABELS[status]}</span>
}
