import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { OidcErrorCode } from '@bookorbit/types'

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(),
}))

vi.mock('@/lib/api', () => ({
  api: apiMock,
}))

vi.mock('vue-sonner', () => ({
  toast: { success: vi.fn<() => void>(), error: vi.fn<() => void>() },
}))

import OidcSettings from '../OidcSettings.vue'

function response(ok: boolean, body: unknown) {
  return { ok, json: async () => body } as Response
}

async function mountCreateForm() {
  const wrapper = mount(OidcSettings, { props: { embedded: true } })
  await flushPromises()

  const addProvider = wrapper.findAll('button').find((button) => button.text().includes('Add Provider'))
  expect(addProvider).toBeDefined()
  await addProvider?.trigger('click')

  await wrapper.get('input[placeholder="https://accounts.example.com"]').setValue('https://pocket-id.example.com')
  return wrapper
}

async function testConnection(wrapper: VueWrapper) {
  const testButton = wrapper.findAll('button').find((button) => button.text() === 'Test')
  expect(testButton).toBeDefined()
  await testButton?.trigger('click')
  await flushPromises()
}

describe('OidcSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    apiMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/v1/app-settings/oidc/providers') return response(true, [])
      return response(false, {})
    })
  })

  it('localizes the private issuer error code returned by the server', async () => {
    apiMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/v1/app-settings/oidc/providers') return response(true, [])
      return response(false, {
        errorCode: OidcErrorCode.PRIVATE_ISSUER_ADDRESS,
        message: 'Server copy must not be rendered',
      })
    })
    const wrapper = await mountCreateForm()

    await testConnection(wrapper)

    expect(wrapper.text()).toContain('The issuer URL resolves to a private or local network address')
    expect(wrapper.text()).not.toContain('Server copy must not be rendered')
  })

  it('localizes an untrusted TLS certificate error without rendering server copy', async () => {
    apiMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/v1/app-settings/oidc/providers') return response(true, [])
      return response(false, {
        errorCode: OidcErrorCode.TLS_CERTIFICATE_UNTRUSTED,
        message: 'Server copy must not be rendered',
      })
    })
    const wrapper = await mountCreateForm()

    await testConnection(wrapper)

    expect(wrapper.text()).toContain('private certificate authority')
    expect(wrapper.text()).toContain('NODE_EXTRA_CA_CERTS')
    expect(wrapper.text()).not.toContain('Server copy must not be rendered')
  })

  it('uses localized generic copy for an unknown server error code', async () => {
    apiMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/v1/app-settings/oidc/providers') return response(true, [])
      return response(false, {
        errorCode: 'oidc_unknown_error',
        message: 'Untranslated server copy',
      })
    })
    const wrapper = await mountCreateForm()

    await testConnection(wrapper)

    expect(wrapper.text()).toContain('Connection failed')
    expect(wrapper.text()).not.toContain('Untranslated server copy')
  })

  it('defaults mobile OAuth callback relay to off, displays the HTTPS callback URI when enabled, and saves the setting', async () => {
    const wrapper = await mountCreateForm()

    expect(wrapper.text()).toContain('Enable mobile OAuth callback relay')
    expect(wrapper.text()).not.toContain('/api/v1/auth/oidc/relay/callback')

    const relaySwitch = wrapper
      .findAll('[role="switch"]')
      .find((el) => el.element.parentElement?.textContent?.includes('Enable mobile OAuth callback relay'))
    expect(relaySwitch).toBeDefined()
    await relaySwitch!.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain(`${window.location.origin}/api/v1/auth/oidc/relay/callback`)
    expect(wrapper.text()).toContain(`${window.location.origin}/oauth2-callback`)

    apiMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/v1/app-settings/oidc/providers' && init?.method === 'POST') {
        return response(true, { id: 1, slug: 'google', mobileCallbackRelay: true })
      }
      return response(true, [])
    })

    await wrapper.get('input[placeholder="keycloak"]').setValue('google')
    await wrapper.get('input[placeholder="Keycloak"]').setValue('Google')
    await wrapper.get('form').trigger('submit.prevent')
    await flushPromises()

    const postCall = apiMock.mock.calls.find(([input, init]) => String(input) === '/api/v1/app-settings/oidc/providers' && init?.method === 'POST')
    expect(postCall).toBeDefined()
    expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({
      slug: 'google',
      mobileCallbackRelay: true,
    })
  })
})
