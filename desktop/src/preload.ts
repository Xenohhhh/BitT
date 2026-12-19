
import { contextBridge, ipcRenderer } from 'electron'

const desktopAPI = {
  platform: process.platform,
  isElectron: true,

  dialogs: {
    openTorrentFile: (): Promise<string | null> => {
      return ipcRenderer.invoke('dialog:open-torrent-file')
    },
  },
}

contextBridge.exposeInMainWorld('desktop', desktopAPI)
