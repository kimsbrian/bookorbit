import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import PairEreaderPage from '@/features/ereader/PairEreaderPage.vue'

const apiMock = vi.fn<(url: string, options?: { method?: string; body?: string }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>>()
const pushMock = vi.fn<(...args: unknown[]) => void>()

vi.mock('@/lib/api', () => ({
  api: (url: string, options?: { method?: string; body?: string }) => apiMock(url, options),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/features/auth/composables/usePermissions', () => ({
  usePermissions: () => ({
    hasPermission: () => false,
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

describe('PairEreaderPage.vue', () => {
  beforeEach(() => {
    apiMock.mockReset()
    pushMock.mockReset()
  })

  it('shows disabled notice when the e-reader portal is turned off', async () => {
    apiMock.mockReturnValueOnce(
      jsonResponse({
        enabled: false,
        sessionDays: 90,
        kindleUrl: 'https://books.example.com/kindle',
        koboUrl: 'https://books.example.com/kobo',
        pairUrl: 'https://books.example.com/pair',
      }),
    )

    const wrapper = mount(PairEreaderPage)
    await flushPromises()

    expect(wrapper.text()).toContain('E-Reader Portal is turned off')
    expect(wrapper.find('#ereader-code-input').exists()).toBe(false)
  })

  it('looks up a pairing code and approves the device with a custom name', async () => {
    apiMock.mockImplementation((url: string) => {
      if (url === '/api/v1/ereader-portal/settings') {
        return jsonResponse({
          enabled: true,
          sessionDays: 90,
          kindleUrl: 'https://books.example.com/kindle',
          koboUrl: 'https://books.example.com/kobo',
          pairUrl: 'https://books.example.com/pair',
        })
      }
      if (url === '/api/v1/ereader-portal/pair/lookup') {
        return jsonResponse({
          code: 'ABCD-2345',
          status: 'pending',
          expiresAt: '2026-12-31T12:00:00.000Z',
          suggestedName: 'Kindle E-Reader',
          userAgentHint: 'Kindle E-Reader',
        })
      }
      if (url === '/api/v1/ereader-portal/pair/approve') {
        return jsonResponse({ approved: true, code: 'ABCD-2345', deviceName: 'Travel Kindle' })
      }
      return jsonResponse({})
    })

    const wrapper = mount(PairEreaderPage)
    await flushPromises()

    await wrapper.get('#ereader-code-input').setValue('abcd-2345')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.text()).toContain('ABCD-2345')
    expect(wrapper.text()).toContain('Kindle E-Reader')

    await wrapper.get('#ereader-device-name').setValue('Travel Kindle')
    const approveBtn = wrapper.findAll('button').find((b) => b.text().includes('Approve E-Reader'))
    expect(approveBtn).toBeTruthy()
    await approveBtn!.trigger('click')
    await flushPromises()

    expect(apiMock).toHaveBeenCalledWith(
      '/api/v1/ereader-portal/pair/approve',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ code: 'ABCD-2345', deviceName: 'Travel Kindle' }),
      }),
    )
    expect(wrapper.text()).toContain('E-Reader Approved')
    expect(wrapper.text()).toContain('Travel Kindle')
  })
})
