import { ApiError, NetworkError } from '../lib/api'

function applicationError(error: ApiError) {
  switch (error.code) {
    case 'EVENT_AFTER_EXIT': return 'Дата события позже выбытия животного.'
    case 'EVENT_BEFORE_BIRTH': return 'Дата события раньше рождения животного.'
    case 'FUTURE_EVENT_DATE': return 'Укажите дату события не в будущем.'
    case 'EVENT_CANCELLED': return 'Запись уже отменена.'
    case 'INACTIVE_IMPORT':
    case 'STALE_IMPORT': return 'Для изменения откройте текущий импорт.'
    case 'TREATMENT_DATE_UNKNOWN': return 'Сверьте дату лечения в исходной записи.'
    case 'TREATMENT_NOT_RESOLVED': return 'Сначала нужна подтверждённая привязка лечения к животному.'
    case 'FUTURE_ADMINISTRATION': return 'Последнее введение не может быть в будущем.'
    case 'ADMINISTRATION_BEFORE_TREATMENT': return 'Последнее введение не может быть раньше даты лечения.'
    case 'INVALID_WITHDRAWAL_END': return 'Срок окончания раньше лечения или последнего введения.'
    case 'CONFLICTING_WITHDRAWAL_END': return 'Указанное окончание раньше окончания записанного периода ожидания.'
    case 'USE_EVENT_CORRECTION': return 'Ручную запись можно исправить в паспорте.'
    case 'EMPTY_REGISTRY': return 'На листе «Реестр» нет строк с данными. Заполните его и загрузите книгу снова.'
    case 'NO_USABLE_REGISTRY': return 'На листе «Реестр» нет строк, пригодных для импорта. Сверьте данные с шаблоном.'
    case 'INVALID_REGISTRY_HEADERS': return 'На листе «Реестр» не хватает обязательных столбцов. Сверьте заголовки с шаблоном.'
    case 'INVALID_WORKBOOK': return 'Не удалось прочитать книгу Excel. Проверьте файл и загрузите его снова.'
    case 'INVALID_IMPORT': return 'Проверьте листы и столбцы книги по шаблону.'
    case 'INVALID_FILE': return 'Выберите книгу Excel с расширением .xlsx.'
    case 'EMPTY_FILE': return 'Выбранный файл пуст.'
    case 'FILE_TOO_LARGE': return 'Размер файла превышает 200 МБ.'
    case 'IMPORT_IN_PROGRESS': return 'Дождитесь завершения обработки другой книги.'
    case 'ACTIVE_IMPORT_CHANGED': return 'Действующий реестр изменился. Обновите отчёт перед повтором.'
    case 'PREVIEW_NOT_FOUND':
    case 'PREVIEW_EXPIRED':
    case 'PREVIEW_FILE_CHANGED': return 'Загрузите книгу заново для предварительной проверки.'
    case 'IMPORT_NOT_COMPLETED':
    case 'PREVIEW_NOT_COMPLETED': return 'Для активации нужна книга, прошедшая проверку.'
  }
  switch (error.status) {
    case 401: return 'Войдите в систему заново.'
    case 403: return 'У вашей роли нет доступа к этому действию.'
    case 404: return 'Запись больше недоступна.'
    case 409: return 'Сведения изменились. Перечитайте запись.'
    case 400:
    case 422: return 'Проверьте заполненные поля.'
    default: return undefined
  }
}

export default function RequestFeedback({ message, error, onRetry }: {
  message: string
  error?: Error | null
  onRetry?: () => void
}) {
  const explanation = error instanceof NetworkError ? 'Нет соединения с сервером.'
    : error instanceof ApiError ? applicationError(error) : error?.message
  return <div className="request-feedback">
    <p role="alert" className="text-err-text">{message}{explanation && ' ' + explanation}</p>
    {onRetry && <button type="button" className="btn-secondary" onClick={onRetry}>Повторить</button>}
    {error instanceof ApiError && <details>
      <summary>Технические подробности</summary>
      <p>HTTP {error.status}{error.code && ' · ' + error.code}</p>
      <p>{error.message}</p>
    </details>}
  </div>
}
