import { expect, test, type Page } from '@playwright/test'

type MockSource = {
  id: number
  readyState: number
  onopen: ((event: Event) => void) | null
  onerror: ((event: Event) => void) | null
  listeners: Map<string, Array<(event: MessageEvent) => void>>
  close: () => void
}

function makeTorrent(id: string, name: string, progress: number) {
  return {
    id,
    engine_id: 1,
    name,
    torrent_path: `C:/torrents/${name}.torrent`,
    save_path: 'D:/BitT-Downloads',
    total_size: '1073741824',
    info_hash_v1: null,
    info_hash_v2: null,
    desired_state: 'active' as const,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    engineStatus: {
      torrentId: 1,
      name,
      state: 'downloading',
      paused: false,
      checking: false,
      progress,
      downloaded: Math.round(progress * 1024 * 1024),
      total: 1024 * 1024,
      downloadRate: 2048,
      uploadRate: 512,
      connectedPeers: 3,
      connectedSeeds: 1,
      totalWanted: 1024 * 1024,
      totalWantedDone: Math.round(progress * 1024 * 1024),
    },
  }
}

async function installControlledEventSource(page: Page) {
  await page.addInitScript(() => {
    const sources: MockSource[] = []
    let nextId = 1

    class ControlledEventSource {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSED = 2
      readonly CONNECTING = 0
      readonly OPEN = 1
      readonly CLOSED = 2
      readonly id: number
      readonly url: string
      readyState = 0
      onopen: ((event: Event) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      listeners = new Map<string, Array<(event: MessageEvent) => void>>()

      constructor(url: string | URL) {
        this.id = nextId++
        this.url = String(url)
        sources.push(this)
      }

      addEventListener(name: string, callback: (event: MessageEvent) => void) {
        const list = this.listeners.get(name) ?? []
        list.push(callback)
        this.listeners.set(name, list)
      }

      close() {
        this.readyState = 2
      }
    }

    Object.defineProperty(window, 'EventSource', {
      configurable: true,
      writable: true,
      value: ControlledEventSource,
    })

    ;(window as any).__recoveryMock = {
      sources,
      getActiveCount() {
        return sources.filter(s => s.readyState !== 2).length
      },
      latest() {
        return sources[sources.length - 1]
      },
      openSource(sourceId: number) {
        const source = sources.find(s => s.id === sourceId)
        if (!source || source.readyState === 2) return
        source.readyState = 1
        source.onopen?.(new Event('open'))
      },
      sendEvent(sourceId: number, name: string, data: unknown, lastEventId = '') {
        const source = sources.find(s => s.id === sourceId)
        if (!source) return
        const event = new MessageEvent(name, {
          data: JSON.stringify(data),
          lastEventId,
        })
        for (const listener of source.listeners.get(name) ?? []) {
          listener(event)
        }
      },
      failWithClosed(sourceId: number) {
        const source = sources.find(s => s.id === sourceId)
        if (!source) return
        source.readyState = 2
        source.onerror?.(new Event('error'))
      },
      failWithConnecting(sourceId: number) {
        const source = sources.find(s => s.id === sourceId)
        if (!source) return
        source.readyState = 0
        source.onerror?.(new Event('error'))
      },
    }
  })
}

test('EventSource.CLOSED triggers single replacement connection, ignores stale callbacks, and cleans up', async ({ page }) => {
  await installControlledEventSource(page)
  await page.route('**/api/torrents**', async route => {
    const pathname = new URL(route.request().url()).pathname
    if (pathname === '/api/torrents/events') return route.abort()
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        count: 1,
        instanceId: 'inst-1',
        version: 100,
        data: [makeTorrent('t-1', 'Recovery ISO', 0.2)],
      }),
    })
  })

  await page.goto('/')
  await expect(page.getByText('Recovery ISO')).toBeVisible()

  const firstId = await page.evaluate(() => (window as any).__recoveryMock.latest().id)
  const initialCount = await page.evaluate(() => (window as any).__recoveryMock.sources.length)

  // Open active source and receive initial session + snapshot.
  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.openSource(id)
    m.sendEvent(id, 'session', { instanceId: 'inst-1' })
    m.sendEvent(id, 'torrents', [{ id: 't-1', engine_id: 1, name: 'Recovery ISO', torrent_path: 'C:/a.torrent', save_path: 'D:/dl', total_size: '100', info_hash_v1: null, info_hash_v2: null, desired_state: 'active', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', engineStatus: { torrentId: 1, name: 'Recovery ISO', state: 'downloading', paused: false, checking: false, progress: 0.25, downloaded: 25, total: 100, downloadRate: 100, uploadRate: 10, connectedPeers: 1, connectedSeeds: 1, totalWanted: 100, totalWantedDone: 25 } }], '101')
  }, firstId)
  await expect(page.locator('.engine-status')).toContainText('Live updates connected')

  // CONNECTING error must NOT create a duplicate EventSource.
  await page.evaluate((id) => (window as any).__recoveryMock.failWithConnecting(id), firstId)
  await expect(page.locator('.engine-status')).toContainText('Reconnecting')
  expect(await page.evaluate(() => (window as any).__recoveryMock.sources.length)).toBe(initialCount)

  // CLOSED error must close active source and schedule recreation of a replacement source.
  await page.evaluate((id) => (window as any).__recoveryMock.failWithClosed(id), firstId)
  await expect(page.locator('.engine-status')).toContainText('Disconnected')
  await expect.poll(() => page.evaluate(() => (window as any).__recoveryMock.sources.length), { timeout: 3000 }).toBe(initialCount + 1)
  expect(await page.evaluate(() => (window as any).__recoveryMock.getActiveCount())).toBe(1)

  const secondId = await page.evaluate(() => (window as any).__recoveryMock.latest().id)

  // Superseded source callback must NOT update UI.
  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.sendEvent(id, 'torrents', [{ id: 't-1', engine_id: 1, name: 'STALE SOURCE', torrent_path: 'C:/a.torrent', save_path: 'D:/dl', total_size: '100', info_hash_v1: null, info_hash_v2: null, desired_state: 'active', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', engineStatus: { torrentId: 1, name: 'STALE SOURCE', state: 'downloading', paused: false, checking: false, progress: 0.99, downloaded: 99, total: 100, downloadRate: 100, uploadRate: 10, connectedPeers: 1, connectedSeeds: 1, totalWanted: 100, totalWantedDone: 99 } }], '999')
  }, firstId)
  await expect(page.getByText('STALE SOURCE')).toHaveCount(0)

  // Open replacement source and emit valid update from new backend instance.
  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.openSource(id)
    m.sendEvent(id, 'session', { instanceId: 'inst-2' })
    m.sendEvent(id, 'torrents', [{ id: 't-1', engine_id: 1, name: 'Recovery ISO', torrent_path: 'C:/a.torrent', save_path: 'D:/dl', total_size: '100', info_hash_v1: null, info_hash_v2: null, desired_state: 'active', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', engineStatus: { torrentId: 1, name: 'Recovery ISO', state: 'downloading', paused: false, checking: false, progress: 0.6, downloaded: 60, total: 100, downloadRate: 200, uploadRate: 20, connectedPeers: 2, connectedSeeds: 1, totalWanted: 100, totalWantedDone: 60 } }], '10')
  }, secondId)
  await expect(page.locator('.engine-status')).toContainText('Live updates connected')
  await expect(page.locator('.torrent-table tbody tr')).toContainText('60.00%')

  // Unmount (navigate away) closes the active EventSource cleanly.
  await page.goto('about:blank')
})

test('preserves unrelated errors on reconnect and clears reconnect error after fresh SSE snapshot', async ({ page }) => {
  await installControlledEventSource(page)
  let failListRequest = false
let failDetails = true

  await page.route('**/api/torrents**', async route => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (pathname === '/api/torrents/events') return route.abort()

    if (pathname === '/api/torrents/t-1' && request.method() === 'GET') {
      if (failDetails) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, message: 'Details service exploded' }),
        })
      }
    }

    if (failListRequest) {
      return route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, message: 'Temporary outage' }),
      })
    }

    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        count: 1,
        instanceId: 'inst-1',
version: 100,
        data: [makeTorrent('t-1', 'Error ISO', 0.3)],
      }),
    })
  })

  await page.goto('/')
  await expect(page.getByText('Error ISO')).toBeVisible()

  const activeId = await page.evaluate(() => (window as any).__recoveryMock.latest().id)

  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.openSource(id)
    m.sendEvent(id, 'session', { instanceId: 'inst-1' })
    m.sendEvent(id, 'torrents', [{ id: 't-1', engine_id: 1, name: 'Error ISO', torrent_path: 'C:/a.torrent', save_path: 'D:/dl', total_size: '100', info_hash_v1: null, info_hash_v2: null, desired_state: 'active', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', engineStatus: { torrentId: 1, name: 'Error ISO', state: 'downloading', paused: false, checking: false, progress: 0.3, downloaded: 30, total: 100, downloadRate: 100, uploadRate: 10, connectedPeers: 1, connectedSeeds: 1, totalWanted: 100, totalWantedDone: 30 } }], '101')
  }, activeId)

  // Trigger an unrelated error banner.
  await page.locator('button[title="Details"]').click()
  const banner = page.locator('.main-content > .error-banner')
  await expect(banner).toContainText('Unable to retrieve torrent details.')

  // Reconnect: wait for React to observe the reconnecting -> connected transition.
  failListRequest = true
  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.failWithConnecting(id)
  }, activeId)
  await expect(page.locator('.engine-status')).toContainText('Reconnecting')

  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.openSource(id)
    m.sendEvent(id, 'torrents', [{ id: 't-1', engine_id: 1, name: 'Error ISO', torrent_path: 'C:/a.torrent', save_path: 'D:/dl', total_size: '100', info_hash_v1: null, info_hash_v2: null, desired_state: 'active', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', engineStatus: { torrentId: 1, name: 'Error ISO', state: 'downloading', paused: false, checking: false, progress: 0.4, downloaded: 40, total: 100, downloadRate: 100, uploadRate: 10, connectedPeers: 1, connectedSeeds: 1, totalWanted: 100, totalWantedDone: 40 } }], '102')
  }, activeId)
  // Unrelated error must NOT be cleared.
  await expect(banner).toContainText('Unable to retrieve torrent details.')

  // Dismiss unrelated error, then verify invalid SSE version is ignored and valid update applies.
  failListRequest = false
  await banner.getByRole('button', { name: 'Dismiss' }).click()
  await expect(banner).toHaveCount(0)

  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.failWithConnecting(id)
  }, activeId)
  await expect(page.locator('.engine-status')).toContainText('Reconnecting')
  await page.evaluate((id) => {
    const m = (window as any).__recoveryMock
    m.openSource(id)
    // Invalid SSE version must be ignored without crashing or clearing valid data.
    m.sendEvent(id, 'torrents', [], 'not-a-number')
    m.sendEvent(id, 'torrents', [{ id: 't-1', engine_id: 1, name: 'Error ISO', torrent_path: 'C:/a.torrent', save_path: 'D:/dl', total_size: '100', info_hash_v1: null, info_hash_v2: null, desired_state: 'active', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', engineStatus: { torrentId: 1, name: 'Error ISO', state: 'downloading', paused: false, checking: false, progress: 0.5, downloaded: 50, total: 100, downloadRate: 100, uploadRate: 10, connectedPeers: 1, connectedSeeds: 1, totalWanted: 100, totalWantedDone: 50 } }], '103')
  }, activeId)
  await expect(page.locator('.torrent-table tbody tr')).toContainText('50.00%')
  await expect(banner).toHaveCount(0)
})
