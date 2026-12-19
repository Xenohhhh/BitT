
import type { Session } from 'electron'

export function configureSessionSecurity(
  appSession: Session,
): void {
  // Deny all renderer permission requests by default.
  appSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false)
    },
  )

  // Deny permission checks by default.
  appSession.setPermissionCheckHandler(() => {
    return false
  })
}
