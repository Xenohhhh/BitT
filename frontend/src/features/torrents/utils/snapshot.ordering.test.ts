import { describe, expect, it } from 'vitest'
import {
  acceptSnapshot,
  activateBackendInstance,
  createSnapshotOrderState,
  isValidStatisticsVersion,
} from './snapshot.ordering'

describe('snapshot ordering and backend instance transitions', () => {
  it('validates statistics versions strictly', () => {
    expect(isValidStatisticsVersion(1)).toBe(true)
    expect(isValidStatisticsVersion(Date.now())).toBe(true)
    expect(isValidStatisticsVersion(0)).toBe(false)
    expect(isValidStatisticsVersion(-5)).toBe(false)
    expect(isValidStatisticsVersion(1.5)).toBe(false)
    expect(isValidStatisticsVersion(NaN)).toBe(false)
    expect(isValidStatisticsVersion(Infinity)).toBe(false)
    expect(isValidStatisticsVersion('123')).toBe(false)
    expect(isValidStatisticsVersion(undefined)).toBe(false)
    expect(isValidStatisticsVersion(null)).toBe(false)
  })

  it('rejects invalid versions without mutating ordering state', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { instanceId: 'a', version: 100 })).toBe(true)
    expect(acceptSnapshot(state, { instanceId: 'a', version: 0 })).toBe(false)
    expect(acceptSnapshot(state, { instanceId: 'a', version: -1 })).toBe(false)
    expect(acceptSnapshot(state, { instanceId: 'a', version: NaN })).toBe(false)
    expect(state.currentInstanceId).toBe('a')
    expect(state.lastVersion).toBe(100)
  })

  it('rejects older or duplicate snapshots from the same backend instance', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 500 })).toBe(true)
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 500 })).toBe(false)
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 499 })).toBe(false)
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 501 })).toBe(true)
  })

  it('allows a legitimate new backend instance to establish a lower version baseline', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 9000 })).toBe(true)
    expect(activateBackendInstance(state, 'backend-2')).toBe(true)
    expect(acceptSnapshot(state, { instanceId: 'backend-2', version: 10 })).toBe(true)
    expect(state.currentInstanceId).toBe('backend-2')
    expect(state.lastVersion).toBe(10)
    expect(state.retiredInstanceIds.has('backend-1')).toBe(true)
  })

  it('rejects delayed snapshots and session announcements from retired backend instances', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 1000 })).toBe(true)
    expect(acceptSnapshot(state, { instanceId: 'backend-2', version: 50 })).toBe(true)

    // Delayed REST response from backend-1 with a higher version must still be rejected.
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 99999 })).toBe(false)
    expect(activateBackendInstance(state, 'backend-1')).toBe(false)
    expect(state.currentInstanceId).toBe('backend-2')
    expect(state.lastVersion).toBe(50)
  })

  it('does not reset lastVersion when session announcement matches current instance', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { instanceId: 'backend-2', version: 200 })).toBe(true)
    expect(activateBackendInstance(state, 'backend-2')).toBe(true)
    expect(acceptSnapshot(state, { instanceId: 'backend-2', version: 150 })).toBe(false)
    expect(state.lastVersion).toBe(200)
  })

  it('blocks missing instanceId responses once session identity is established', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { instanceId: 'backend-1', version: 100 })).toBe(true)
    expect(acceptSnapshot(state, { instanceId: null, version: 500 })).toBe(false)
    expect(acceptSnapshot(state, { version: 500 })).toBe(false)
    expect(state.lastVersion).toBe(100)
  })

  it('preserves strict version ordering when no instanceId has been seen yet', () => {
    const state = createSnapshotOrderState()
    expect(acceptSnapshot(state, { version: 10 })).toBe(true)
    expect(acceptSnapshot(state, { version: 9 })).toBe(false)
    expect(acceptSnapshot(state, { version: 10 })).toBe(false)
    expect(acceptSnapshot(state, { version: 11 })).toBe(true)
  })
})
