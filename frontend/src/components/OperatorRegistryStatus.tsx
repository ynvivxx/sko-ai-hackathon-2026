import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { getHerdSummary, getImports } from '../lib/api'
import { operatorRefreshOptions } from '../lib/operatorAnalytics'

export const OPERATOR_ACTIVE_REGISTRY_KEY = ['imports', 'operator-active-registry'] as const

export default function OperatorRegistryStatus({ pinnedImport, currentUrl }: {
  pinnedImport?: string
  currentUrl: string
}) {
  const query = useQuery({
    ...operatorRefreshOptions,
    queryKey: OPERATOR_ACTIVE_REGISTRY_KEY,
    enabled: !!pinnedImport,
    queryFn: async () => {
      const imports = await getImports()
      const active = imports.find(item => item.isActive)
      return { imports, activeId: active?.id ?? (await getHerdSummary()).importId }
    },
  })
  if (!pinnedImport) return <p className="operator-registry-current">Текущий реестр</p>
  const chosen = query.data?.imports.find(item => item.id === pinnedImport)
  const previous = !!query.data && query.data.activeId !== pinnedImport
  const text = query.isError ? 'Не удалось проверить активный реестр'
    : !query.data ? 'Проверяем, какой реестр активен…'
      : previous ? 'Открыт предыдущий реестр' : 'Текущий реестр закреплён в ссылке'
  return <div className={'operator-registry-context' + (previous || query.isError ? ' operator-registry-context--notice' : '')}>
    <p><strong>{text}</strong>{chosen?.filename && <span> · {chosen.filename}</span>}</p>
    <Link className="text-action" to={currentUrl}>Перейти к активному</Link>
  </div>
}
