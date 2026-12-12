export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—'
  }

  if (bytes === 0) {
    return '0 B'
  }

  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const index = Math.min(
    Math.max(0, Math.floor(Math.log(bytes) / Math.log(1024))),
    units.length - 1,
  )

  const value = bytes / Math.pow(1024, index)

  return `${value.toFixed(index === 0 ? 0 : 2)} ${units[index]}`
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) {
    return '—'
  }

  return `${formatBytes(bytesPerSecond)}/s`
}

export function formatProgress(progress: number): string {
  if (!Number.isFinite(progress)) {
    return '—'
  }

  const percentage = Math.min(
    100,
    Math.max(0, progress * 100),
  )

  return `${percentage.toFixed(2)}%`
}