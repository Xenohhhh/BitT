import { describe, expect, it } from 'vitest'
import { formatBytes, formatProgress, formatSpeed } from './torrent.formatters'

describe('formatBytes', () => {
  it('formats zero and byte-sized values', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1023)).toBe('1023 B')
  })

  it('uses binary units', () => {
    expect(formatBytes(1024)).toBe('1.00 KiB')
    expect(formatBytes(1024 ** 2)).toBe('1.00 MiB')
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.50 GiB')
    expect(formatBytes(1024 ** 4)).toBe('1.00 TiB')
  })

  it('rejects negative and non-finite values', () => {
    expect(formatBytes(-1)).toBe('—')
    expect(formatBytes(NaN)).toBe('—')
    expect(formatBytes(Infinity)).toBe('—')
  })
})

describe('formatSpeed', () => {
  it('formats transfer rates per second', () => {
    expect(formatSpeed(0)).toBe('0 B/s')
    expect(formatSpeed(2048)).toBe('2.00 KiB/s')
  })

  it('rejects invalid transfer rates', () => {
    expect(formatSpeed(-1)).toBe('—')
    expect(formatSpeed(Infinity)).toBe('—')
  })
})

describe('formatProgress', () => {
  it('converts fractional progress to a percentage', () => {
    expect(formatProgress(0)).toBe('0.00%')
    expect(formatProgress(0.2482)).toBe('24.82%')
    expect(formatProgress(1)).toBe('100.00%')
  })

  it('clamps out-of-range progress', () => {
    expect(formatProgress(-0.25)).toBe('0.00%')
    expect(formatProgress(1.25)).toBe('100.00%')
  })

  it('rejects non-finite progress', () => {
    expect(formatProgress(NaN)).toBe('—')
    expect(formatProgress(Infinity)).toBe('—')
  })
})
