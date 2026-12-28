// Same wall clock in model input and in browser citations, regardless of host TZ.
const taipei = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})
export function taipeiTime(value: string) {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? taipei.format(date) + '（台灣時間）'
    : value
}

export function modelData(data: Record<string, unknown>) {
  return JSON.parse(
    JSON.stringify(data, (key, value) =>
      /^(publishTime|createdAt|updatedAt|publishedAt|fetchedAt|scheduledAt)$/.test(
        key
      ) &&
      typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT/.test(value)
        ? taipeiTime(value)
        : value
    )
  )
}
