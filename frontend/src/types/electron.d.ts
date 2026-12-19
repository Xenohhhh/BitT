
interface DesktopAPI {
  platform: string
  isElectron: boolean

  dialogs: {
    openTorrentFile: () => Promise<string | null>
  }
}

declare global {
  interface Window {
    desktop: DesktopAPI
  }
}

export {}
