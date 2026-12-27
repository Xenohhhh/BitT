import { expect, test, type Page } from '@playwright/test'

type DesiredState = 'active' | 'paused'
type Torrent = {
  id: string
  engine_id: number | null
  name: string
  torrent_path: string
  save_path: string
  total_size: string | null
  info_hash_v1: string | null
  info_hash_v2: string | null
  desired_state: DesiredState
  created_at: string
  updated_at: string
  engineStatus: {
    torrentId: number
    name: string
    state: string
    paused: boolean
    checking: boolean
    progress: number
    downloaded: number
    total: number
    downloadRate: number
    uploadRate: number
    connectedPeers: number
    connectedSeeds: number
    totalWanted: number
    totalWantedDone: number
  } | null
}

function torrent(id: string, name: string, desired_state: DesiredState): Torrent {
  return {
    id,
    engine_id: Number(id.slice(-1)) || 1,
    name,
    torrent_path: `C:/torrents/${name}.torrent`,
    save_path: 'D:/BitT-Downloads',
    total_size: '1073741824',
    info_hash_v1: null,
    info_hash_v2: null,
    desired_state,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    engineStatus: {
      torrentId: Number(id.slice(-1)) || 1,
      name,
      state: desired_state === 'active' ? 'downloading' : 'checking_files',
      paused: desired_state === 'paused',
      checking: desired_state === 'paused',
      progress: 0.25,
      downloaded: 256 * 1024,
      total: 1024 * 1024,
      downloadRate: desired_state === 'active' ? 2048 : 0,
      uploadRate: desired_state === 'active' ? 1024 : 0,
      connectedPeers: 3,
      connectedSeeds: 2,
      totalWanted: 1024 * 1024,
      totalWantedDone: 256 * 1024,
    },
  }
}

const initialLibrary = [
  torrent('torrent-1', 'Ubuntu ISO', 'active'),
  torrent('torrent-2', 'Debian ISO', 'paused'),
]

type Harness = {
  library: Torrent[]
  push: () => Promise<void>
  disconnect: () => Promise<void>
  reconnect: () => Promise<void>
  delayNextListResponse: () => {
    started: Promise<void>
    release: () => void
  }
  delayNextPauseAcknowledgement: () => void
  rejectNextAdd: (message: string, status?: number) => void
  rejectNextTorrentDetails: (message: string) => void
  rejectNextRemoval: (message: string) => void
  lastDeleteOptions: () => { deleteDownloadedFiles?: boolean } | null
}

async function setup(page: Page, initial: Torrent[] = initialLibrary): Promise<Harness> {
  const library = structuredClone(initial)

  // Replace EventSource before the application mounts. The simulation is
  // browser-side only: no C++ engine, TCP IPC, tracker, or file downloads.
  await page.addInitScript(() => {
    const activeKeydownListeners = new Set<EventListenerOrEventListenerObject>()
    const originalAddEventListener = window.addEventListener.bind(window)
    const originalRemoveEventListener = window.removeEventListener.bind(window)
    const trackedWindow = window as typeof window & {
      __bittKeydownListenerCount: () => number
    }

    trackedWindow.__bittKeydownListenerCount = () => activeKeydownListeners.size
    ;(window as any).addEventListener = (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (!listener) return
      if (type === 'keydown') activeKeydownListeners.add(listener)
      originalAddEventListener(type, listener, options)
    }
    ;(window as any).removeEventListener = (
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (!listener) return
      if (type === 'keydown') activeKeydownListeners.delete(listener)
      originalRemoveEventListener(type, listener, options)
    }

    type MockSource = {
      readyState: number
      onopen: ((event: Event) => void) | null
      onerror: ((event: Event) => void) | null
      listeners: Map<string, Array<(event: MessageEvent) => void>>
      close: () => void
    }
    const sources: MockSource[] = []
    const mockWindow = window as typeof window & {
      __bittMock: {
        sources: MockSource[]
        snapshot: unknown[] | null
        snapshotVersion: number
        send: (items: unknown[], version?: number) => void
        fail: () => void
      }
    }
    class FakeEventSource {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSED = 2
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSED = 2
      readonly url: string
      readyState = 0
      onopen: ((event: Event) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      listeners = new Map<string, Array<(event: MessageEvent) => void>>()
      constructor(url: string | URL) {
        this.url = String(url)
        sources.push(this)
        setTimeout(() => {
          if (this.readyState === 2) return
          this.readyState = 1
          this.onopen?.(new Event('open'))
          if (mockWindow.__bittMock.snapshot !== null) {
            mockWindow.__bittMock.send(mockWindow.__bittMock.snapshot, mockWindow.__bittMock.snapshotVersion)
          }
        }, 20)
      }
      addEventListener(name: string, callback: (event: MessageEvent) => void) {
        const list = this.listeners.get(name) ?? []
        list.push(callback)
        this.listeners.set(name, list)
      }
      close() { this.readyState = 2 }
    }

    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      writable: true,
      value: FakeEventSource,
    })

    mockWindow.__bittMock = {
      sources,
      snapshot: null,
      snapshotVersion: 0,
      send(items, version) {
        this.snapshot = items
        this.snapshotVersion = version ?? this.snapshotVersion + 1
        for (const source of sources) {
          if (source.readyState !== 1) continue
          const event = new MessageEvent('torrents', {
            data: JSON.stringify(items),
            lastEventId: String(this.snapshotVersion),
          })
          for (const listener of source.listeners.get('torrents') ?? []) listener(event)
        }
      },
      fail() {
        for (const source of sources) {
          if (source.readyState !== 1) continue
          source.onerror?.(new Event('error'))
        }
      },
    }
  })

  let nextAddError: { message: string; status: number } | null = null
  let nextDetailsError: string | null = null
  let nextRemovalError: string | null = null
  let mostRecentDeleteOptions: { deleteDownloadedFiles?: boolean } | null = null
  let delayPauseAcknowledgement = false
  let snapshotVersion = 0
  let nextListDelay: {
    started: () => void
    wait: Promise<void>
  } | null = null

  await page.route('**/api/torrents**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname
    const method = request.method()
    const json = (data: unknown, status = 200) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(data),
    })

    if (pathname === '/api/torrents/events') {
      // EventSource is replaced in addInitScript; avoid a real proxy fallback.
      return route.abort()
    }
    if (pathname === '/api/torrents' && method === 'GET') {
      const version = ++snapshotVersion
      if (nextListDelay) {
        const delay = nextListDelay
        nextListDelay = null
        delay.started()
        await delay.wait
      }
      return json({ success: true, count: library.length, version, data: library })
    }
    if (pathname === '/api/torrents' && method === 'POST') {
      if (nextAddError) {
        const { message, status } = nextAddError
        nextAddError = null
        return json({ success: false, message }, status)
      }

      const payload = request.postDataJSON() as { torrentPath: string; savePath: string }
      const created = torrent(`torrent-${library.length + 1}`, 'Added ISO', 'paused')
      created.torrent_path = payload.torrentPath
      created.save_path = payload.savePath
      library.push(created)
      return json({ success: true, data: created }, 201)
    }
    const match = pathname.match(/^\/api\/torrents\/([^/]+)(?:\/(pause|resume))?$/)
    if (!match) return json({ success: false, message: 'Not found' }, 404)
    const item = library.find(entry => entry.id === match[1])
    if (!item) return json({ success: false, message: 'Not found' }, 404)
    if (method === 'GET') {
      if (nextDetailsError) {
        const message = nextDetailsError
        nextDetailsError = null
        return json({ success: false, message }, 500)
      }

      return json({ success: true, data: item })
    }
    if (method === 'DELETE') {
      mostRecentDeleteOptions = request.postDataJSON() as { deleteDownloadedFiles?: boolean } | null
      if (nextRemovalError) {
        const message = nextRemovalError
        nextRemovalError = null
        return json({ success: false, message }, 500)
      }
      library.splice(library.indexOf(item), 1)
      return json({ success: true, message: 'Torrent removed' })
    }
    if (method === 'POST' && (match[2] === 'pause' || match[2] === 'resume')) {
      const desired_state = match[2] === 'pause' ? 'paused' : 'active'
      item.desired_state = desired_state
      const delayedPause = desired_state === 'paused' && delayPauseAcknowledgement
      delayPauseAcknowledgement = false
      if (item.engineStatus && !delayedPause) {
        item.engineStatus.paused = desired_state === 'paused'
        item.engineStatus.state = desired_state === 'paused' ? 'checking_files' : 'downloading'
        item.engineStatus.downloadRate = desired_state === 'paused' ? 0 : 2048
        item.engineStatus.uploadRate = desired_state === 'paused' ? 0 : 1024
      }
      return json({ success: true, data: item })
    }
    return json({ success: false, message: 'Not found' }, 404)
  })

  await page.goto('/')

await expect(page.locator('.torrent-table tbody tr')).toHaveCount(
  initial.length || 1,
)

// Wait for the simulated SSE connection to open.
await expect(page.locator('.engine-status')).toContainText(
  'Waiting for statistics',
)

// Deliver the initial SSE snapshot.
const initialSseVersion = ++snapshotVersion
await page.evaluate(({ items, version }) => {
  (window as any).__bittMock.send(items, version)
}, { items: library, version: initialSseVersion })

// Now the frontend should have fresh statistics.
await expect(page.locator('.engine-status')).toContainText(
  'Live updates connected',
)

  return {
    library,
    delayNextListResponse: () => {
      let markStarted!: () => void
      let release!: () => void
      const started = new Promise<void>(resolve => { markStarted = resolve })
      const wait = new Promise<void>(resolve => { release = resolve })
      nextListDelay = { started: markStarted, wait }
      return { started, release }
    },
    delayNextPauseAcknowledgement: () => {
      delayPauseAcknowledgement = true
    },
    rejectNextAdd: (message, status = 400) => {
      nextAddError = { message, status }
    },
    rejectNextTorrentDetails: message => {
      nextDetailsError = message
    },
    rejectNextRemoval: message => {
      nextRemovalError = message
    },
    lastDeleteOptions: () => mostRecentDeleteOptions,
    push: async () => {
      const version = ++snapshotVersion
      await page.evaluate(({ items, snapshotVersion }) => {
        (window as any).__bittMock.send(items, snapshotVersion)
      }, { items: library, snapshotVersion: version })
    },
    disconnect: () => page.evaluate(() => {
      (window as any).__bittMock.fail()
    }),
    reconnect: async () => {
      const version = ++snapshotVersion
      await page.evaluate(({ items, snapshotVersion }) => {
        (window as any).__bittMock.send(items, snapshotVersion)
      }, { items: library, snapshotVersion: version })
    },
  }
}

test('renders live statistics and aggregate transfer rates', async ({ page }) => {
  await setup(page)
  const ubuntu = page.locator('.torrent-table tbody tr').filter({ hasText: 'Ubuntu ISO' })
  await expect(ubuntu).toContainText('25.00%')
  await expect(ubuntu).toContainText('2.00 KiB/s')
  await expect(ubuntu).toContainText('3')
  await expect(ubuntu).toContainText('2')
  await expect(page.locator('.aggregate-download')).toContainText('2.00 KiB/s')
  await expect(page.locator('.engine-status')).toContainText('Live updates connected')
})

test('checking torrent progress is shown as checking instead of a download percentage', async ({ page }) => {
  const checkingTorrent = torrent('torrent-3', 'Restored Paused ISO', 'paused')
  checkingTorrent.engineStatus!.checking = true
  checkingTorrent.engineStatus!.progress = 0.82
  checkingTorrent.engineStatus!.state = 'checking_files'

  const harness = await setup(page, [checkingTorrent])
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Restored Paused ISO' })
  await expect(row.locator('.progress-label')).toHaveText('Checking files…')
  await expect(row.locator('.progress-fill')).toHaveCSS('width', '0px')

  harness.library[0].engineStatus!.checking = false
  harness.library[0].engineStatus!.state = 'finished'
  harness.library[0].engineStatus!.progress = 0.82
  const sse = page.locator('.torrent-table tbody tr').filter({ hasText: 'Restored Paused ISO' })
  await harness.push()
  await expect(sse.locator('.progress-label')).toHaveText('82.00%')
})

test('persisted metadata size is shown for active, paused, and completed torrents', async ({ page }) => {
  const active = torrent('torrent-3', 'Active Large ISO', 'active')
  const paused = torrent('torrent-4', 'Paused Multi-file', 'paused')
  const completed = torrent('torrent-5', 'Completed Seed', 'active')
  active.total_size = '5368709120'
  paused.total_size = '7340032'
  completed.total_size = '9007199254740993'
  completed.engineStatus!.state = 'seeding'
  completed.engineStatus!.progress = 1

  for (const item of [active, paused, completed]) {
    item.engineStatus!.total = 0
  }

  await setup(page, [active, paused, completed])

  const row = (name: string) => page.locator('.torrent-table tbody tr').filter({ hasText: name })
  await expect(row('Active Large ISO')).toContainText('5.00 GiB')
  await expect(row('Paused Multi-file')).toContainText('7.00 MiB')
  await expect(row('Completed Seed')).toContainText('8192.00 TiB')

  await row('Completed Seed').locator('button[title="Details"]').click()
  const totalSize = page.locator('.details-modal .detail-row')
    .filter({ hasText: 'Total size' }).locator('span').last()
  await expect(totalSize).toHaveText('8192.00 TiB')
})

test('missing metadata does not use a possibly misleading engine total', async ({ page }) => {
  const legacy = torrent('torrent-6', 'Legacy Unknown Size', 'active')
  legacy.total_size = null
  legacy.engineStatus!.total = 4096

  await setup(page, [legacy])
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Legacy Unknown Size' })
  await expect(row.locator('td').nth(5)).toHaveText('—')
})

test('search and Active / Paused filters work together', async ({ page }) => {
  await setup(page)
  const rows = page.locator('.torrent-table tbody tr')
  await page.getByPlaceholder('Search torrents...').fill('Ubuntu')
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Ubuntu ISO')
  await page.getByPlaceholder('Search torrents...').fill('no such torrent')
  await expect(page.getByText('No matching torrents')).toBeVisible()
  await page.getByPlaceholder('Search torrents...').clear()
  await page.getByRole('button', { name: /Paused.*1/ }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Debian ISO')
  await page.getByRole('button', { name: /Active.*1/ }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText('Ubuntu ISO')
})

test('adds a torrent through the form and updates the library', async ({ page }) => {
  await setup(page)
  await page.locator('.topbar .primary-button').click()
  await expect(page.getByRole('heading', { name: 'Add Torrent' })).toBeVisible()
  await page.getByPlaceholder('C:\\Downloads\\example.torrent').fill('C:/fixtures/added.torrent')
  await page.getByPlaceholder('D:\\Downloads').fill('D:/downloads')
  await page.getByRole('button', { name: 'Add Torrent', exact: true }).last().click()
  await expect(page.getByText('Added ISO')).toBeVisible()
  await expect(page.locator('.torrent-table tbody tr')).toHaveCount(3)
})

test('add errors stay in the modal, preserve values, dismiss, and allow retry', async ({ page }) => {
  const harness = await setup(page)
  await page.locator('.topbar .primary-button').click()

  const torrentPath = page.getByPlaceholder('C:\\Downloads\\example.torrent')
  const savePath = page.getByPlaceholder('D:\\Downloads')
  await torrentPath.fill('C:/fixtures/existing.torrent')
  await savePath.fill('D:/downloads/existing')

  harness.rejectNextAdd('This torrent has already been added', 409)
  await page.getByRole('button', { name: 'Add Torrent', exact: true }).last().click()

  const alert = page.getByRole('alert')
  await expect(alert).toContainText('This torrent has already been added')
  await expect(alert).toBeVisible()
  await expect(page.locator('.modal')).toContainText('This torrent has already been added')
  await expect(torrentPath).toHaveValue('C:/fixtures/existing.torrent')
  await expect(savePath).toHaveValue('D:/downloads/existing')

  await page.getByRole('button', { name: 'Dismiss add torrent error' }).click()
  await expect(alert).toHaveCount(0)

  harness.rejectNextAdd('The specified path is inaccessible', 400)
  await page.getByRole('button', { name: 'Add Torrent', exact: true }).last().click()
  await expect(alert).toContainText('The specified path is inaccessible')
  await expect(torrentPath).toHaveValue('C:/fixtures/existing.torrent')
  await expect(savePath).toHaveValue('D:/downloads/existing')

  await savePath.fill('D:/downloads/corrected')
  await page.getByRole('button', { name: 'Add Torrent', exact: true }).last().click()

  await expect(page.locator('.modal')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByText('Added ISO')).toBeVisible()

  await page.locator('.topbar .primary-button').click()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('unrelated request failures remain in the global error banner', async ({ page }) => {
  const harness = await setup(page)
  harness.rejectNextTorrentDetails('Unable to retrieve torrent details.')

  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Ubuntu ISO' })
  await row.locator('button[title="Details"]').click()

  const globalError = page.locator('.main-content > .error-banner')
  await expect(globalError).toContainText('Unable to retrieve torrent details.')
  await expect(page.locator('.modal')).toHaveCount(0)
})

test('Ctrl+K focuses search from another input and selects its current value', async ({ page }) => {
  await setup(page)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    })
  })

  const search = page.getByPlaceholder('Search torrents...')
  await search.fill('replace this')
  await page.evaluate(() => {
    const otherInput = document.createElement('input')
    otherInput.setAttribute('aria-label', 'Unrelated input')
    document.body.append(otherInput)
    otherInput.focus()
  })

  const controlShortcut = await page.evaluate(() => {
    const shortcut = new KeyboardEvent('keydown', {
      key: 'k', ctrlKey: true, bubbles: true, cancelable: true,
    })
    window.dispatchEvent(shortcut)
    const searchInput = document.querySelector<HTMLInputElement>(
      'input[placeholder="Search torrents..."]',
    )
    return {
      defaultPrevented: shortcut.defaultPrevented,
      focused: document.activeElement === searchInput,
      selection: [searchInput?.selectionStart, searchInput?.selectionEnd],
    }
  })

  expect(controlShortcut.defaultPrevented).toBe(true)
  expect(controlShortcut.focused).toBe(true)
  expect(controlShortcut.selection).toEqual([0, 'replace this'.length])
  await search.fill('Ubuntu')
  await expect(page.locator('.torrent-table tbody tr')).toHaveCount(1)
  await expect(page.locator('.torrent-table tbody tr').first()).toContainText('Ubuntu ISO')

  await page.evaluate(() => {
    const textarea = document.createElement('textarea')
    textarea.setAttribute('aria-label', 'Unrelated textarea')
    document.body.append(textarea)
    textarea.focus()
  })
  const textareaShortcutFocusedSearch = await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'k', ctrlKey: true, bubbles: true, cancelable: true,
    }))
    return document.activeElement === document.querySelector(
      'input[placeholder="Search torrents..."]',
    )
  })
  expect(textareaShortcutFocusedSearch).toBe(true)

  await search.fill('Debian')
  const searchShortcutFocusedSearch = await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'k', ctrlKey: true, bubbles: true, cancelable: true,
    }))
    return document.activeElement === document.querySelector(
      'input[placeholder="Search torrents..."]',
    )
  })
  expect(searchShortcutFocusedSearch).toBe(true)
  await expect(page.locator('.torrent-table tbody tr')).toHaveCount(1)
  await expect(page.locator('.torrent-table tbody tr').first()).toContainText('Debian ISO')
})

test('Meta+K focuses search on macOS and unrelated shortcuts are not prevented', async ({ page }) => {
  await setup(page)
  const search = page.getByPlaceholder('Search torrents...')
  const listenerCountBeforeRerender = await page.evaluate(
    () => (window as any).__bittKeydownListenerCount(),
  )

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'platform', {
      configurable: true,
      value: 'MacIntel',
    })
    const shortcut = new KeyboardEvent('keydown', {
      key: 'k',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    })
    document.activeElement?.dispatchEvent(shortcut)
    ;(window as any).__bittMetaShortcutPrevented = shortcut.defaultPrevented

    const unrelated = new KeyboardEvent('keydown', {
      key: 'l',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    window.dispatchEvent(unrelated)
    ;(window as any).__bittUnrelatedShortcutPrevented = unrelated.defaultPrevented
  })

  await expect(search).toBeFocused()
  expect(await page.evaluate(() => (window as any).__bittMetaShortcutPrevented)).toBe(true)
  expect(await page.evaluate(() => (window as any).__bittUnrelatedShortcutPrevented)).toBe(false)
  expect(listenerCountBeforeRerender).toBeGreaterThan(0)

  await search.fill('Debian')
  await expect(page.locator('.torrent-table tbody tr')).toHaveCount(1)
  await page.locator('.topbar .primary-button').click()
  await expect(page.getByRole('heading', { name: 'Add Torrent' })).toBeVisible()
  expect(await page.evaluate(() => (window as any).__bittKeydownListenerCount()))
    .toBe(listenerCountBeforeRerender)
})

test('seeding rows and aggregate rates retain upload but exclude download rate', async ({ page }) => {
  const seeder = torrent('torrent-3', 'Seeded ISO', 'active')
  const downloader = torrent('torrent-4', 'Downloading ISO', 'active')
  seeder.engineStatus!.state = 'seeding'
  seeder.engineStatus!.downloadRate = 0
  seeder.engineStatus!.uploadRate = 1536
  downloader.engineStatus!.state = 'downloading'
  downloader.engineStatus!.downloadRate = 2048
  downloader.engineStatus!.uploadRate = 512

  const harness = await setup(page, [seeder, downloader])
  harness.library[0].engineStatus!.state = 'seeding'
  harness.library[0].engineStatus!.downloadRate = 0
  harness.library[0].engineStatus!.uploadRate = 1536
  harness.library[1].engineStatus!.state = 'downloading'
  harness.library[1].engineStatus!.downloadRate = 2048
  harness.library[1].engineStatus!.uploadRate = 512
  await harness.push()

  const seedingRow = page.locator('.torrent-table tbody tr').filter({ hasText: 'Seeded ISO' })
  const downloadingRow = page.locator('.torrent-table tbody tr').filter({ hasText: 'Downloading ISO' })
  await expect(seedingRow.locator('.download-speed')).toHaveText('0 B/s')
  await expect(seedingRow.locator('.upload-speed')).toHaveText('1.50 KiB/s')
  await expect(downloadingRow.locator('.download-speed')).toHaveText('2.00 KiB/s')
  await expect(page.locator('.aggregate-download')).toContainText('2.00 KiB/s')
  await expect(page.locator('.aggregate-upload')).toContainText('2.00 KiB/s')
})

test('older HTTP refresh cannot overwrite a newer SSE snapshot', async ({ page }) => {
  const harness = await setup(page)
  const delayedList = harness.delayNextListResponse()
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Ubuntu ISO' })

  const pauseAction = row.locator('button[title="Pause"]').click()
  await delayedList.started

  harness.library[0].engineStatus!.progress = 0.75
  await harness.push()
  await expect(row).toContainText('75.00%')

  delayedList.release()
  await pauseAction
  await expect(row).toContainText('75.00%')
})

test('pause transition keeps rates until the engine reports paused', async ({ page }) => {
  const harness = await setup(page)
  harness.delayNextPauseAcknowledgement()
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Ubuntu ISO' })

  await row.locator('button[title="Pause"]').click()
  await expect(row.locator('button[title="Resume"]')).toBeVisible()
  await expect(row.locator('.download-speed')).toHaveText('2.00 KiB/s')
  await expect(row.locator('.upload-speed')).toHaveText('1.00 KiB/s')

  harness.library[0].engineStatus!.paused = true
  harness.library[0].engineStatus!.downloadRate = 0
  harness.library[0].engineStatus!.uploadRate = 0
  await harness.push()

  await expect(row.locator('.download-speed')).toHaveText('0 B/s')
  await expect(row.locator('.upload-speed')).toHaveText('0 B/s')
  await expect(page.locator('.aggregate-download')).toContainText('0 B/s')
  await expect(page.locator('.aggregate-upload')).toContainText('0 B/s')
})

test('pauses and resumes a torrent using row actions', async ({ page }) => {
  await setup(page)

  const row = page.locator('.torrent-table tbody tr')
    .filter({ hasText: 'Ubuntu ISO' })

  await row.locator('button[title="Pause"]').click()

  await expect(row.locator('button[title="Resume"]')).toBeVisible()

  await expect(row).toContainText('Paused')
  await expect(row.locator('.download-speed')).toHaveText('0 B/s')
  await expect(row.locator('.upload-speed')).toHaveText('0 B/s')

  await row.locator('button[title="Resume"]').click()

  await expect(row.locator('button[title="Pause"]')).toBeVisible()
})

test('details modal uses live SSE updates', async ({ page }) => {
  const harness = await setup(page)
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Ubuntu ISO' })
  await row.locator('button[title="Details"]').click()
  await expect(page.locator('.details-modal')).toContainText('Ubuntu ISO')
  await expect(page.locator('.details-modal')).toContainText('25.00%')
  harness.library[0].engineStatus!.progress = 0.75
  await harness.push()
  await expect(page.locator('.details-modal')).toContainText('75.00%')
  await page.locator('.details-modal .secondary-button').click()
  await expect(page.locator('.details-modal')).toHaveCount(0)
})

test('remove torrent only keeps its files by default and updates after API success', async ({ page }) => {
  const harness = await setup(page)
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Debian ISO' })
  await row.locator('button[title="Remove"]').click()

  const dialog = page.getByRole('dialog', { name: 'Debian ISO' })
  await expect(dialog).toContainText('Download location: D:/BitT-Downloads')
  await dialog.getByRole('button', { name: 'Remove torrent only' }).click()

  await expect(page.locator('.torrent-table tbody tr')).toHaveCount(1)
  await expect(page.getByText('Debian ISO')).toHaveCount(0)
  expect(harness.lastDeleteOptions()).toEqual({ deleteDownloadedFiles: false })
})

test('destructive removal requires confirmation; cancellation preserves torrent and files', async ({ page }) => {
  const harness = await setup(page)
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Debian ISO' })
  await row.locator('button[title="Remove"]').click()

  await page.getByRole('button', { name: 'Remove torrent and downloaded files' }).click()
  const confirmation = page.getByRole('alert')
  await expect(confirmation).toContainText('Permanently delete downloaded files for Debian ISO')
  await expect(confirmation).toContainText('D:/BitT-Downloads')
  await page.getByRole('button', { name: 'Cancel file deletion' }).click()

  await expect(page.getByRole('dialog', { name: 'Debian ISO' })).toBeVisible()
  await expect(row).toBeVisible()
  expect(harness.lastDeleteOptions()).toBeNull()
})

test('failed destructive removal shows an error and successful retry removes the row', async ({ page }) => {
  const harness = await setup(page)
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Debian ISO' })
  await row.locator('button[title="Remove"]').click()
  harness.rejectNextRemoval('A file is locked; the torrent was restored.')

  await page.getByRole('button', { name: 'Remove torrent and downloaded files' }).click()
  await page.getByRole('button', { name: 'Permanently delete files' }).click()
  await expect(page.locator('.main-content > .error-banner'))
    .toContainText('A file is locked; the torrent was restored.')
  await expect(row).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Debian ISO' })).toBeVisible()
  expect(harness.lastDeleteOptions()).toEqual({ deleteDownloadedFiles: true })

  await page.getByRole('button', { name: 'Permanently delete files' }).click()
  await expect(page.locator('.torrent-table tbody tr')).toHaveCount(1)
  await expect(page.getByText('Debian ISO')).toHaveCount(0)
})

test('SSE failure shows stale data, then reconnects without refresh', async ({ page }) => {
  const harness = await setup(page)
  await expect(page.locator('.engine-status')).toContainText('Live updates connected')
  await harness.disconnect()
  await expect(page.locator('.engine-status')).toContainText('Reconnecting')
  await expect(page.locator('.stale-statistics-banner')).toBeVisible()
  await expect(page.getByText('Ubuntu ISO')).toBeVisible()
  // Native EventSource retries and emits a fresh snapshot on reconnection.
  await harness.reconnect()
  await expect(page.locator('.engine-status')).toContainText('Live updates connected', { timeout: 8000 })
  await expect(page.locator('.stale-statistics-banner')).toHaveCount(0)
})

test('empty library shows the expected message', async ({ page }) => {
  await setup(page, [])
  await expect(page.getByText('Your library is empty')).toBeVisible()
})
