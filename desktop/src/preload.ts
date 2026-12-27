import { contextBridge, ipcRenderer } from 'electron'

interface PickerResult {
  status: 'selected' | 'canceled' | 'error'
  path?: string
  message?: string
}

const desktopAPI = {
  platform: process.platform,
  isElectron: true,

  dialogs: {
    openTorrentFile: (): Promise<PickerResult> => {
      return ipcRenderer.invoke('dialog:open-torrent-file')
    },
    openDownloadDirectory: (): Promise<PickerResult> => {
      return ipcRenderer.invoke('dialog:open-download-directory')
    },
    getDefaultDownloadDirectory: (): Promise<string | null> => {
      return ipcRenderer.invoke('dialog:get-default-download-directory')
    },
  },
}

contextBridge.exposeInMainWorld('desktop', desktopAPI)
