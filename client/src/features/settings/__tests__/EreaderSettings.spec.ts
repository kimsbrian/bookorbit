import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import EreaderSettings from '@/features/settings/EreaderSettings.vue'

const apiMock = vi.fn<(url: string, options?: { method?: string; body?: string }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>>()
const pushMock = vi.fn<(...args: unknown[]) => void>()
const permissionsSet = new Set<string>()

vi.mock('@/lib/api', () => ({
  api: (url: string, options?: { method?: string; body?: string }) => apiMock(url, options),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/features/auth/composables/usePermissions', () => ({
  usePermissions: () => ({
    hasPermission: (perm: string) => permissionsSet.has(perm),
  }),
}))

vi.mock('vue-sonner', () => ({
  toast: { success: vi.fn<(...args: unknown[]) => void>(), error: vi.fn<(...args: unknown[]) => void>() },
}))

function jsonResponse(body: unknown, ok = true) {
  return Promise.resolve({
    ok,
    json: () => Promise.resolve(body),
  })
}

describe('EreaderSettings.vue', () => {
  beforeEach(() => {
    apiMock.mockReset()
    pushMock.mockReset()
    permissionsSet.clear()
  })

  it('hides admin toggle and session lifetime for non-admin users while showing paired devices', async () => {
    apiMock.mockImplementation((url: string) => {
      if (url === '/api/v1/ereader-portal/settings') {
        return jsonResponse({
          enabled: true,
          autoRedirect: true,
          sessionDays: 90,
          kindleUrl: 'https://books.example.com/kindle',
          koboUrl: 'https://books.example.com/kobo',
          pairUrl: 'https://books.example.com/pair',
        })
      }
      if (url === '/api/v1/ereader-portal/devices') {
        return jsonResponse([
          {
            id: 5,
            userId: 10,
            name: 'Kindle Paperwhite',
            userAgentHint: 'Kindle E-Reader',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: null,
            expiresAt: '2026-04-01T00:00:00.000Z',
          },
        ])
      }
      return jsonResponse({})
    })

    const wrapper = mount(EreaderSettings)
    await flushPromises()

    expect(wrapper.find('[data-testid="ereader-enabled-toggle"]').exists()).toBe(false)
    expect(wrapper.find('#ereader-code-input').exists()).toBe(true)
    expect(wrapper.text()).toContain('Kindle Paperwhite')
    const readonlyValues = wrapper.findAll('input[readonly]').map((input) => (input.element as HTMLInputElement).value)
    expect(readonlyValues).toContain('https://books.example.com/kindle')
    expect(readonlyValues).toContain('https://books.example.com/kobo')
  })

  it('allows administrators to toggle the portal, toggle auto-redirect, and revoke paired devices', async () => {
    permissionsSet.add('manage_app_settings')
    permissionsSet.add('manage_users')

    let currentSettings = {
      enabled: false,
      autoRedirect: true,
      sessionDays: 90,
      kindleUrl: 'https://books.example.com/kindle',
      koboUrl: 'https://books.example.com/kobo',
      pairUrl: 'https://books.example.com/pair',
    }

    apiMock.mockImplementation((url: string, options?: { method?: string; body?: string }) => {
      if (url === '/api/v1/ereader-portal/settings' && !options?.method) {
        return jsonResponse(currentSettings)
      }
      if (url === '/api/v1/ereader-portal/settings' && options?.method === 'PATCH') {
        const parsed = JSON.parse(options.body ?? '{}')
        currentSettings = { ...currentSettings, ...parsed }
        return jsonResponse(currentSettings)
      }
      if (url === '/api/v1/ereader-portal/devices') {
        return jsonResponse([
          {
            id: 8,
            userId: 1,
            name: 'Kobo Clara',
            userAgentHint: 'Kobo E-Reader',
            createdAt: '2026-01-01T00:00:00.000Z',
            lastUsedAt: '2026-01-05T00:00:00.000Z',
            expiresAt: '2026-04-01T00:00:00.000Z',
          },
        ])
      }
      if (url === '/api/v1/ereader-portal/devices/8' && options?.method === 'DELETE') {
        return jsonResponse({ revoked: true, id: 8 })
      }
      return jsonResponse({})
    })

    const wrapper = mount(EreaderSettings)
    await flushPromises()

    const toggle = wrapper.get('[data-testid="ereader-enabled-toggle"]')
    expect(toggle.attributes('aria-checked')).toBe('false')
    await toggle.trigger('click')
    await flushPromises()

    expect(apiMock).toHaveBeenCalledWith(
      '/api/v1/ereader-portal/settings',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ enabled: true }) }),
    )
    expect(toggle.attributes('aria-checked')).toBe('true')

    const autoRedirectToggle = wrapper.get('[data-testid="ereader-auto-redirect-toggle"]')
    expect(autoRedirectToggle.attributes('aria-checked')).toBe('true')
    await autoRedirectToggle.trigger('click')
    await flushPromises()

    expect(apiMock).toHaveBeenCalledWith(
      '/api/v1/ereader-portal/settings',
      expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ autoRedirect: false }) }),
    )
    expect(autoRedirectToggle.attributes('aria-checked')).toBe('false')

    const revokeButton = wrapper.findAll('button').find((btn) => btn.text().includes('Revoke'))
    expect(revokeButton).toBeTruthy()
    await revokeButton!.trigger('click')
    await flushPromises()

    expect(apiMock).toHaveBeenCalledWith('/api/v1/ereader-portal/devices/8', { method: 'DELETE' })
    expect(wrapper.text()).not.toContain('Kobo Clara')
  })
})
