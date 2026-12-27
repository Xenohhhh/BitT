export interface SnapshotOrderState {
  currentInstanceId: string | null
  lastVersion: number
  retiredInstanceIds: Set<string>
}

export interface SnapshotCandidate {
  instanceId?: string | null
  version: number
}

export function createSnapshotOrderState(): SnapshotOrderState {
  return {
    currentInstanceId: null,
    lastVersion: -1,
    retiredInstanceIds: new Set<string>(),
  }
}

export function isValidStatisticsVersion(version: unknown): version is number {
  return (
    typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    version > 0
  )
}

export function normalizeInstanceId(instanceId: unknown): string | null {
  if (typeof instanceId !== 'string') {
    return null
  }

  const trimmed = instanceId.trim()
  return trimmed.length > 0 ? trimmed : null
}

export type SnapshotRejectionReason =
  | 'invalid_version'
  | 'retired_instance'
  | 'stale_version'
  | 'missing_instance_id'

export interface SnapshotDecision {
  accepted: boolean
  reason?: SnapshotRejectionReason
  transitionedInstance?: boolean
  previousInstanceId: string | null
  currentInstanceId: string | null
  previousVersion: number
  currentVersion: number
  retiredInstanceIds: string[]
}

export interface InstanceActivationDecision {
  accepted: boolean
  reason?: 'invalid_instance_id' | 'retired_instance'
  transitioned: boolean
  previousInstanceId: string | null
  currentInstanceId: string | null
  retiredInstanceIds: string[]
}

/**
 * Transitions the session tracker to a new backend instance ID and returns
 * diagnostic details without altering activation semantics.
 */
export function activateBackendInstanceWithReason(
  state: SnapshotOrderState,
  rawInstanceId: unknown,
): InstanceActivationDecision {
  const previousInstanceId = state.currentInstanceId
  const instanceId = normalizeInstanceId(rawInstanceId)

  if (instanceId === null) {
    return {
      accepted: false,
      reason: 'invalid_instance_id',
      transitioned: false,
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  if (state.retiredInstanceIds.has(instanceId)) {
    return {
      accepted: false,
      reason: 'retired_instance',
      transitioned: false,
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  if (state.currentInstanceId === instanceId) {
    return {
      accepted: true,
      transitioned: false,
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  if (state.currentInstanceId !== null) {
    state.retiredInstanceIds.add(state.currentInstanceId)
  }

  state.currentInstanceId = instanceId
  state.lastVersion = -1
  return {
    accepted: true,
    transitioned: true,
    previousInstanceId,
    currentInstanceId: state.currentInstanceId,
    retiredInstanceIds: Array.from(state.retiredInstanceIds),
  }
}

/**
 * Transitions the session tracker to a new backend instance ID.
 * Returns true if the session is accepted as current (new or already current),
 * or false if the instance ID is invalid or has already been retired.
 */
export function activateBackendInstance(
  state: SnapshotOrderState,
  rawInstanceId: unknown,
): boolean {
  return activateBackendInstanceWithReason(state, rawInstanceId).accepted
}

/**
 * Evaluates whether an incoming REST or SSE snapshot should be applied and
 * returns explicit diagnostic details without altering acceptance semantics.
 */
export function acceptSnapshotWithReason(
  state: SnapshotOrderState,
  candidate: SnapshotCandidate,
): SnapshotDecision {
  const previousInstanceId = state.currentInstanceId
  const previousVersion = state.lastVersion

  if (!isValidStatisticsVersion(candidate.version)) {
    return {
      accepted: false,
      reason: 'invalid_version',
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      previousVersion,
      currentVersion: state.lastVersion,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  const instanceId = normalizeInstanceId(candidate.instanceId)

  if (instanceId !== null) {
    if (state.retiredInstanceIds.has(instanceId)) {
      return {
        accepted: false,
        reason: 'retired_instance',
        previousInstanceId,
        currentInstanceId: state.currentInstanceId,
        previousVersion,
        currentVersion: state.lastVersion,
        retiredInstanceIds: Array.from(state.retiredInstanceIds),
      }
    }

    if (state.currentInstanceId !== instanceId) {
      if (state.currentInstanceId !== null) {
        state.retiredInstanceIds.add(state.currentInstanceId)
      }

      state.currentInstanceId = instanceId
      state.lastVersion = candidate.version
      return {
        accepted: true,
        transitionedInstance: true,
        previousInstanceId,
        currentInstanceId: state.currentInstanceId,
        previousVersion,
        currentVersion: state.lastVersion,
        retiredInstanceIds: Array.from(state.retiredInstanceIds),
      }
    }

    if (candidate.version <= state.lastVersion) {
      return {
        accepted: false,
        reason: 'stale_version',
        previousInstanceId,
        currentInstanceId: state.currentInstanceId,
        previousVersion,
        currentVersion: state.lastVersion,
        retiredInstanceIds: Array.from(state.retiredInstanceIds),
      }
    }

    state.lastVersion = candidate.version
    return {
      accepted: true,
      transitionedInstance: false,
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      previousVersion,
      currentVersion: state.lastVersion,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  // Once a backend instanceId has been established, responses missing instanceId
  // must not bypass session ordering or reset the version baseline.
  if (state.currentInstanceId !== null) {
    return {
      accepted: false,
      reason: 'missing_instance_id',
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      previousVersion,
      currentVersion: state.lastVersion,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  // Compatibility path for legacy/mock responses when no instanceId has been seen yet.
  if (candidate.version <= state.lastVersion) {
    return {
      accepted: false,
      reason: 'stale_version',
      previousInstanceId,
      currentInstanceId: state.currentInstanceId,
      previousVersion,
      currentVersion: state.lastVersion,
      retiredInstanceIds: Array.from(state.retiredInstanceIds),
    }
  }

  state.lastVersion = candidate.version
  return {
    accepted: true,
    transitionedInstance: false,
    previousInstanceId,
    currentInstanceId: state.currentInstanceId,
    previousVersion,
    currentVersion: state.lastVersion,
    retiredInstanceIds: Array.from(state.retiredInstanceIds),
  }
}

/**
 * Determines whether an incoming REST or SSE snapshot should be applied.
 * Mutates `state` and returns true when accepted, otherwise returns false.
 */
export function acceptSnapshot(
  state: SnapshotOrderState,
  candidate: SnapshotCandidate,
): boolean {
  return acceptSnapshotWithReason(state, candidate).accepted
}
