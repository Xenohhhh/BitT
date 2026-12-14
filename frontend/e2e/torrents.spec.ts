import { expect, test, type Page } from '@playwright/test'

type DesiredState = 'active' | 'paused'
type Torrent = {
  id: string
  engine_id: number | null
  name: string
  torrent_path: string
  save_path: string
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
}

async function setup(page: Page, initial: Torrent[] = initialLibrary): Promise<Harness> {
  const library = structuredClone(initial)

  // Replace EventSource before the application mounts. The simulation is
  // browser-side only: no C++ engine, TCP IPC, tracker, or file downloads.
  await page.addInitScript(() => {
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
        send: (items: unknown[]) => void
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
            mockWindow.__bittMock.send(mockWindow.__bittMock.snapshot)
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
      send(items) {
        this.snapshot = items
        for (const source of sources) {
          if (source.readyState !== 1) continue
          const event = new MessageEvent('torrents', { data: JSON.stringify(items) })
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
      return json({ success: true, count: library.length, data: library })
    }
    if (pathname === '/api/torrents' && method === 'POST') {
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
    if (method === 'GET') return json({ success: true, data: item })
    if (method === 'DELETE') {
      library.splice(library.indexOf(item), 1)
      return json({ success: true, message: 'Torrent removed' })
    }
    if (method === 'POST' && (match[2] === 'pause' || match[2] === 'resume')) {
      const desired_state = match[2] === 'pause' ? 'paused' : 'active'
      item.desired_state = desired_state
      if (item.engineStatus) {
        item.engineStatus.paused = desired_state === 'paused'
        item.engineStatus.state = desired_state === 'paused' ? 'checking_files' : 'downloading'
        item.engineStatus.downloadRate = desired_state === 'paused' ? 0 : 2048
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
await page.evaluate(items => {
  (window as any).__bittMock.send(items)
}, library)

// Now the frontend should have fresh statistics.
await expect(page.locator('.engine-status')).toContainText(
  'Live updates connected',
)

  return {
    library,
    push: () => page.evaluate(items => {
      (window as any).__bittMock.send(items)
    }, library),
    disconnect: () => page.evaluate(() => {
      (window as any).__bittMock.fail()
    }),
    reconnect: () => page.evaluate(items => {
      (window as any).__bittMock.send(items)
    }, library),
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

test('pauses and resumes a torrent using row actions', async ({ page }) => {
  await setup(page)

  const row = page.locator('.torrent-table tbody tr')
    .filter({ hasText: 'Ubuntu ISO' })

  await row.locator('button[title="Pause"]').click()

  await expect(row.locator('button[title="Resume"]')).toBeVisible()

  await expect(row).toContainText('Paused')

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

test('remove confirmation deletes the selected row', async ({ page }) => {
  await setup(page)
  page.once('dialog', dialog => dialog.accept())
  const row = page.locator('.torrent-table tbody tr').filter({ hasText: 'Debian ISO' })
  await row.locator('button[title="Remove"]').click()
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
  // Hook reconnects at 3 seconds. FakeEventSource opens and emits the snapshot.
  await expect(page.locator('.engine-status')).toContainText('Live updates connected', { timeout: 8000 })
  await expect(page.locator('.stale-statistics-banner')).toHaveCount(0)
})

test('empty library shows the expected message', async ({ page }) => {
  await setup(page, [])
  await expect(page.getByText('Your library is empty')).toBeVisible()
})
