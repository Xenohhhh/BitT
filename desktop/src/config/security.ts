
import type { Session } from "electron";

const DEVELOPMENT_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' http://127.0.0.1:3000 ws://localhost:5173",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const PRODUCTION_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' http://127.0.0.1:3000",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export function configureSessionSecurity(
  appSession: Session,
  isDevelopment: boolean,
): void {
  appSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => {
      callback(false);
    },
  );

  appSession.setPermissionCheckHandler(() => false);

  appSession.webRequest.onHeadersReceived(
    (details, callback) => {
      const isTrustedDocument = isDevelopment
        ? details.url.startsWith("http://localhost:5173/")
        : details.url.startsWith("file://");

      if (!isTrustedDocument) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }

      const csp = isDevelopment
        ? DEVELOPMENT_CSP
        : PRODUCTION_CSP;

      const headers = { ...details.responseHeaders };

      // Replace any existing CSP rather than allowing conflicting policies.
      delete headers["Content-Security-Policy"];
      delete headers["content-security-policy"];

      headers["Content-Security-Policy"] = [csp];

      callback({ responseHeaders: headers });
    },
  );
}
