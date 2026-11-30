export function loginDestination(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\r\n]/.test(value)) return '/'
  try {
    const url = new URL(value, 'http://bovid.local')
    if (url.origin !== 'http://bovid.local' || !['/','/animals','/events','/issues','/imports','/milk-restrictions','/operator/analytics'].includes(url.pathname)) return '/'
    return url.pathname + url.search + url.hash
  } catch { return '/' }
}
