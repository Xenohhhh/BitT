interface DesktopPickerResult {
  status: 'selected' | 'canceled' | 'error'
  path?: string
  message?: string
}

interface DesktopAPI {
  platform: string
  isElectron: boolean

  dialogs: {
    openTorrentFile: () => Promise<DesktopPickerResult>
    openDownloadDirectory: () => Promise<DesktopPickerResult>
    getDefaultDownloadDirectory: () => Promise<string | null>
  }
}

declare global {
  interface Window {
    desktop: DesktopAPI
  }
}

export {}
