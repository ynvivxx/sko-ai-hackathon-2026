import type { ReactNode } from 'react'
import { Info, TriangleAlert } from 'lucide-react'
import type { Guidance } from '../lib/dataGuidance'

export default function DataNotice({ guidance, children }: { guidance: Guidance; children?: ReactNode }) {
  const Icon = guidance.level === 'info' ? Info : TriangleAlert
  return <div className={'data-notice data-notice--'+guidance.level} role="note">
    <Icon size={17} aria-hidden="true" />
    <div><strong>{guidance.title}</strong><p>{guidance.meaning}</p>
      <details><summary>Что делать · {guidance.owner}</summary><p>{guidance.next}</p>
        {children && <div className="data-notice-actions">{children}</div>}
      </details>
    </div>
  </div>
}
