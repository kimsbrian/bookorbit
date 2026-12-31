<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { BookOpen, Copy, Link2, Tablet, Trash2 } from '@lucide/vue'
import { toast } from 'vue-sonner'
import { EREADER_SESSION_DAYS_OPTIONS, type EreaderDeviceSummary, type EreaderSessionDays, type EreaderSettings } from '@bookorbit/types'

import { Button } from '@/components/ui/button'
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import EreaderPairCard from '@/features/ereader/components/EreaderPairCard.vue'
import { formatDate } from '@/i18n/formatters'
import { api } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'

const { t } = useI18n()
const { hasPermission } = usePermissions()

const canManageSettings = computed(() => hasPermission('manage_app_settings'))
const canManageUsers = computed(() => hasPermission('manage_users'))

const loading = ref(true)
const savingSettings = ref(false)
const revokingDeviceId = ref<number | null>(null)
const error = ref<string | null>(null)
const settings = ref<EreaderSettings | null>(null)
const devices = ref<EreaderDeviceSummary[]>([])
const deviceScope = ref<'mine' | 'all'>('mine')

const kindleUrl = computed(() => settings.value?.kindleUrl || `${window.location.origin}/kindle`)
const koboUrl = computed(() => settings.value?.koboUrl || `${window.location.origin}/kobo`)
const pairUrl = computed(() => settings.value?.pairUrl || `${window.location.origin}/pair`)

async function loadDevices() {
  const query = deviceScope.value === 'all' && canManageUsers.value ? '?scope=all' : ''
  const res = await api(`/api/v1/ereader-portal/devices${query}`)
  if (res.ok) {
    devices.value = await res.json()
  }
}

onMounted(async () => {
  try {
    const [settingsRes] = await Promise.all([api('/api/v1/ereader-portal/settings'), loadDevices()])
    if (settingsRes.ok) {
      settings.value = await settingsRes.json()
    } else {
      error.value = t('settings.ereader.loadFailed')
    }
  } catch {
    error.value = t('settings.ereader.loadFailed')
  } finally {
    loading.value = false
  }
})

async function handleToggleEnabled(nextEnabled: boolean) {
  if (!canManageSettings.value || savingSettings.value) return
  savingSettings.value = true
  try {
    const res = await api('/api/v1/ereader-portal/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: nextEnabled }),
    })
    if (!res.ok) {
      toast.error(t('settings.ereader.updateFailed'))
      return
    }
    settings.value = await res.json()
    toast.success(nextEnabled ? t('settings.ereader.enabledToast') : t('settings.ereader.disabledToast'))
  } catch {
    toast.error(t('settings.ereader.updateFailed'))
  } finally {
    savingSettings.value = false
  }
}

async function handleToggleAutoRedirect(nextAutoRedirect: boolean) {
  if (!canManageSettings.value || savingSettings.value) return
  savingSettings.value = true
  try {
    const res = await api('/api/v1/ereader-portal/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoRedirect: nextAutoRedirect }),
    })
    if (!res.ok) {
      toast.error(t('settings.ereader.updateFailed'))
      return
    }
    settings.value = await res.json()
    toast.success(nextAutoRedirect ? t('settings.ereader.autoRedirectEnabledToast') : t('settings.ereader.autoRedirectDisabledToast'))
  } catch {
    toast.error(t('settings.ereader.updateFailed'))
  } finally {
    savingSettings.value = false
  }
}

async function handleSessionDaysChange(event: Event) {
  if (!canManageSettings.value || savingSettings.value) return
  const target = event.target as HTMLSelectElement
  const sessionDays = Number.parseInt(target.value, 10) as EreaderSessionDays
  savingSettings.value = true
  try {
    const res = await api('/api/v1/ereader-portal/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionDays }),
    })
    if (!res.ok) {
      toast.error(t('settings.ereader.updateFailed'))
      return
    }
    settings.value = await res.json()
    toast.success(t('settings.ereader.sessionUpdatedToast'))
  } catch {
    toast.error(t('settings.ereader.updateFailed'))
  } finally {
    savingSettings.value = false
  }
}

async function handleCopyKindleUrl() {
  const ok = await copyToClipboard(kindleUrl.value)
  if (ok) {
    toast.success(t('settings.ereader.urlCopied'))
  } else {
    toast.error(t('settings.ereader.urlCopyFailed'))
  }
}

async function handleCopyKoboUrl() {
  const ok = await copyToClipboard(koboUrl.value)
  if (ok) {
    toast.success(t('settings.ereader.urlCopied'))
  } else {
    toast.error(t('settings.ereader.urlCopyFailed'))
  }
}

async function handleCopyPairUrl() {
  const ok = await copyToClipboard(pairUrl.value)
  if (ok) {
    toast.success(t('settings.ereader.urlCopied'))
  } else {
    toast.error(t('settings.ereader.urlCopyFailed'))
  }
}

async function handleShowMyDevices() {
  if (deviceScope.value === 'mine') return
  deviceScope.value = 'mine'
  await loadDevices()
}

async function handleShowAllDevices() {
  if (deviceScope.value === 'all' || !canManageUsers.value) return
  deviceScope.value = 'all'
  await loadDevices()
}

async function handleRevokeDevice(device: EreaderDeviceSummary) {
  if (revokingDeviceId.value !== null) return
  revokingDeviceId.value = device.id
  try {
    const res = await api(`/api/v1/ereader-portal/devices/${device.id}`, { method: 'DELETE' })
    if (!res.ok) {
      toast.error(t('settings.ereader.revokeFailed'))
      return
    }
    devices.value = devices.value.filter((item) => item.id !== device.id)
    toast.success(t('settings.ereader.revokedToast', { name: device.name }))
  } catch {
    toast.error(t('settings.ereader.revokeFailed'))
  } finally {
    revokingDeviceId.value = null
  }
}

async function handleDeviceApproved() {
  await loadDevices()
}

function formatShortDate(iso: string | null): string {
  if (!iso) return t('settings.ereader.neverUsed')
  return formatDate(new Date(iso), { year: 'numeric', month: 'short', day: 'numeric' })
}
</script>

<template>
  <div v-if="loading" class="settings-loading-state">
    {{ t('common.loading') }}
  </div>
  <div v-else-if="error" class="settings-error-state">
    {{ error }}
  </div>
  <template v-else-if="settings">
    <div v-if="canManageSettings" class="mb-6">
      <p class="settings-group-label">{{ t('settings.common.nav.ereader') }}</p>
      <div class="settings-card">
        <div class="settings-row">
          <div class="min-w-0">
            <p class="settings-label">{{ t('settings.ereader.enableTitle') }}</p>
            <p class="settings-hint settings-prose">{{ t('settings.ereader.enableDescription') }}</p>
          </div>
          <ToggleSwitch
            :model-value="settings.enabled"
            :disabled="savingSettings"
            class="self-start md:self-auto"
            data-testid="ereader-enabled-toggle"
            @update:model-value="handleToggleEnabled"
          />
        </div>

        <div v-if="settings.enabled" class="settings-subgroup">
          <div class="settings-row">
            <div class="min-w-0">
              <p class="settings-label">{{ t('settings.ereader.autoRedirectTitle') }}</p>
              <p class="settings-hint settings-prose">{{ t('settings.ereader.autoRedirectDescription') }}</p>
            </div>
            <ToggleSwitch
              :model-value="settings.autoRedirect"
              :disabled="savingSettings"
              class="self-start md:self-auto"
              data-testid="ereader-auto-redirect-toggle"
              @update:model-value="handleToggleAutoRedirect"
            />
          </div>

          <div class="settings-row">
            <div class="min-w-0">
              <label for="ereader-session-days" class="settings-label">{{ t('settings.ereader.sessionDaysTitle') }}</label>
              <p class="settings-hint settings-prose">{{ t('settings.ereader.sessionDaysDescription') }}</p>
            </div>
            <select
              id="ereader-session-days"
              :value="settings.sessionDays"
              :disabled="savingSettings"
              class="select-field w-full md:w-40 shrink-0"
              @change="handleSessionDaysChange"
            >
              <option v-for="days in EREADER_SESSION_DAYS_OPTIONS" :key="days" :value="days">
                {{ t('settings.ereader.daysOption', { days }) }}
              </option>
            </select>
          </div>
        </div>
      </div>
    </div>

    <div class="mb-6">
      <p class="settings-group-label">{{ t('settings.ereader.connectTitle') }}</p>
      <div v-if="!settings.enabled" class="settings-card">
        <div class="px-4 py-3.5 md:px-5 md:py-4 text-sm text-muted-foreground">
          {{ t('settings.ereader.disabledBanner') }}
        </div>
      </div>
      <div v-else class="settings-card">
        <div class="p-4 md:p-5">
          <EreaderPairCard @approved="handleDeviceApproved" />
        </div>

        <div class="flex flex-col gap-2 bg-card px-4 py-3 md:flex-row md:items-center md:px-5">
          <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground md:w-48 shrink-0">
            <BookOpen :size="14" class="shrink-0" />
            <span>{{ t('settings.ereader.kindleUrlLabel') }}</span>
          </div>
          <input
            :value="kindleUrl"
            readonly
            class="w-full min-w-0 truncate bg-transparent text-sm text-foreground outline-none select-all md:flex-1"
          />
          <Button
            variant="outline"
            size="sm"
            class="w-full shrink-0 md:w-auto"
            :aria-label="t('settings.ereader.copyKindleUrl')"
            @click="handleCopyKindleUrl"
          >
            <Copy :size="12" />
            {{ t('settings.reader.opds.copy') }}
          </Button>
        </div>

        <div class="flex flex-col gap-2 bg-card px-4 py-3 md:flex-row md:items-center md:px-5">
          <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground md:w-48 shrink-0">
            <BookOpen :size="14" class="shrink-0" />
            <span>{{ t('settings.ereader.koboUrlLabel') }}</span>
          </div>
          <input :value="koboUrl" readonly class="w-full min-w-0 truncate bg-transparent text-sm text-foreground outline-none select-all md:flex-1" />
          <Button
            variant="outline"
            size="sm"
            class="w-full shrink-0 md:w-auto"
            :aria-label="t('settings.ereader.copyKoboUrl')"
            @click="handleCopyKoboUrl"
          >
            <Copy :size="12" />
            {{ t('settings.reader.opds.copy') }}
          </Button>
        </div>

        <div class="flex flex-col gap-2 bg-card px-4 py-3 md:flex-row md:items-center md:px-5">
          <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground md:w-48 shrink-0">
            <Link2 :size="14" class="shrink-0" />
            <span>{{ t('settings.ereader.pairUrlLabel') }}</span>
          </div>
          <input :value="pairUrl" readonly class="w-full min-w-0 truncate bg-transparent text-sm text-foreground outline-none select-all md:flex-1" />
          <Button
            variant="outline"
            size="sm"
            class="w-full shrink-0 md:w-auto"
            :aria-label="t('settings.ereader.copyPairUrl')"
            @click="handleCopyPairUrl"
          >
            <Copy :size="12" />
            {{ t('settings.reader.opds.copy') }}
          </Button>
        </div>

        <div class="bg-card px-4 py-3.5 md:px-5">
          <ol class="list-decimal space-y-1 pl-5 text-xs text-muted-foreground settings-prose">
            <li>{{ t('settings.ereader.step1') }}</li>
            <li>{{ t('settings.ereader.step2') }}</li>
            <li>{{ t('settings.ereader.step3') }}</li>
          </ol>
        </div>
      </div>
    </div>

    <div class="mb-6">
      <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p class="settings-group-label mb-0">{{ t('settings.ereader.devicesTitle') }}</p>
        <div v-if="canManageUsers" class="inline-flex rounded-md border border-border bg-muted/40 p-0.5 text-xs">
          <button
            type="button"
            class="rounded-sm px-2.5 py-1 font-medium transition-colors"
            :class="deviceScope === 'mine' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
            @click="handleShowMyDevices"
          >
            {{ t('settings.ereader.myDevices') }}
          </button>
          <button
            type="button"
            class="rounded-sm px-2.5 py-1 font-medium transition-colors"
            :class="deviceScope === 'all' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
            @click="handleShowAllDevices"
          >
            {{ t('settings.ereader.allUsersDevices') }}
          </button>
        </div>
      </div>

      <div v-if="devices.length === 0" class="settings-empty-state">
        <p class="text-sm text-muted-foreground">{{ t('settings.ereader.noDevices') }}</p>
        <p class="settings-hint mt-1">{{ t('settings.ereader.devicesDescription') }}</p>
      </div>

      <div v-else class="settings-card">
        <div v-for="device in devices" :key="device.id" class="settings-row">
          <div class="flex min-w-0 items-start gap-3">
            <Tablet :size="16" class="mt-0.5 shrink-0 text-muted-foreground" />
            <div class="min-w-0">
              <div class="flex flex-wrap items-center gap-2">
                <p class="settings-label truncate">{{ device.name }}</p>
                <span v-if="device.username" class="settings-state-pill">
                  {{ device.username }}
                </span>
              </div>
              <p class="settings-hint">
                {{ t('settings.ereader.pairedAt', { date: formatShortDate(device.createdAt) }) }}
                &middot;
                {{ t('settings.ereader.lastUsedAt', { date: formatShortDate(device.lastUsedAt) }) }}
                &middot;
                {{ t('settings.ereader.expiresAt', { date: formatShortDate(device.expiresAt) }) }}
              </p>
            </div>
          </div>

          <Button
            variant="outline"
            size="sm"
            class="w-full shrink-0 text-destructive hover:text-destructive md:w-auto"
            :disabled="revokingDeviceId === device.id"
            @click="handleRevokeDevice(device)"
          >
            <Trash2 :size="13" />
            {{ t('settings.ereader.revokeButton') }}
          </Button>
        </div>
      </div>
    </div>
  </template>
</template>
