<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { BookOpen, Copy, Tablet, Trash2 } from '@lucide/vue'
import { toast } from 'vue-sonner'
import { EREADER_SESSION_DAYS_OPTIONS, type EreaderDeviceSummary, type EreaderSessionDays, type EreaderSettings } from '@bookorbit/types'

import { Button } from '@/components/ui/button'
import ToggleSwitch from '@/components/ui/ToggleSwitch.vue'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import EreaderPairCard from '@/features/ereader/components/EreaderPairCard.vue'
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

const portalUrl = computed(() => settings.value?.portalUrl || `${window.location.origin}/ereader`)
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

async function handleCopyPortalUrl() {
  const ok = await copyToClipboard(portalUrl.value)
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

function formatDate(iso: string | null): string {
  if (!iso) return t('settings.ereader.neverUsed')
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}
</script>

<template>
  <div class="space-y-6">
    <div v-if="loading" class="rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground">
      {{ t('common.loading') }}
    </div>

    <div v-else-if="error" class="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
      {{ error }}
    </div>

    <template v-else-if="settings">
      <section v-if="canManageSettings" class="space-y-5 rounded-xl border border-border bg-card p-5">
        <div class="flex items-start justify-between gap-4">
          <div class="space-y-1">
            <h3 class="text-base font-semibold text-foreground">{{ t('settings.ereader.enableTitle') }}</h3>
            <p class="text-sm text-muted-foreground">{{ t('settings.ereader.enableDescription') }}</p>
          </div>
          <ToggleSwitch
            :model-value="settings.enabled"
            :disabled="savingSettings"
            data-testid="ereader-enabled-toggle"
            @update:model-value="handleToggleEnabled"
          />
        </div>

        <div class="flex flex-col gap-2 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div class="space-y-0.5">
            <label for="ereader-session-days" class="text-sm font-medium text-foreground">
              {{ t('settings.ereader.sessionDaysTitle') }}
            </label>
            <p class="text-xs text-muted-foreground">{{ t('settings.ereader.sessionDaysDescription') }}</p>
          </div>
          <select
            id="ereader-session-days"
            :value="settings.sessionDays"
            :disabled="savingSettings"
            class="h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
            @change="handleSessionDaysChange"
          >
            <option v-for="days in EREADER_SESSION_DAYS_OPTIONS" :key="days" :value="days">
              {{ t('settings.ereader.daysOption', { days }) }}
            </option>
          </select>
        </div>
      </section>

      <section class="space-y-4 rounded-xl border border-border bg-card p-5">
        <div class="flex items-center gap-2.5">
          <BookOpen class="h-5 w-5 text-primary" />
          <h3 class="text-base font-semibold text-foreground">{{ t('settings.ereader.connectTitle') }}</h3>
        </div>

        <p v-if="!settings.enabled" class="rounded-lg border border-border bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
          {{ t('settings.ereader.disabledBanner') }}
        </p>

        <template v-else>
          <EreaderPairCard @approved="handleDeviceApproved" />

          <div class="grid gap-3 border-t border-border pt-4 sm:grid-cols-2">
            <div class="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
              <div class="text-xs font-medium text-muted-foreground">{{ t('settings.ereader.portalUrlLabel') }}</div>
              <div class="flex items-center gap-2">
                <code class="min-w-0 flex-1 truncate text-xs text-foreground">{{ portalUrl }}</code>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-7 w-7 shrink-0"
                  :aria-label="t('settings.ereader.copyPortalUrl')"
                  @click="handleCopyPortalUrl"
                >
                  <Copy class="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div class="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
              <div class="text-xs font-medium text-muted-foreground">{{ t('settings.ereader.pairUrlLabel') }}</div>
              <div class="flex items-center gap-2">
                <code class="min-w-0 flex-1 truncate text-xs text-foreground">{{ pairUrl }}</code>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-7 w-7 shrink-0"
                  :aria-label="t('settings.ereader.copyPairUrl')"
                  @click="handleCopyPairUrl"
                >
                  <Copy class="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>

          <ol class="list-decimal space-y-1.5 pl-5 text-sm text-muted-foreground">
            <li>{{ t('settings.ereader.step1') }}</li>
            <li>{{ t('settings.ereader.step2') }}</li>
            <li>{{ t('settings.ereader.step3') }}</li>
          </ol>
        </template>
      </section>

      <section class="space-y-4 rounded-xl border border-border bg-card p-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-base font-semibold text-foreground">{{ t('settings.ereader.devicesTitle') }}</h3>
            <p class="text-sm text-muted-foreground">{{ t('settings.ereader.devicesDescription') }}</p>
          </div>

          <div v-if="canManageUsers" class="inline-flex rounded-lg border border-border bg-muted/40 p-0.5 text-xs">
            <button
              type="button"
              class="rounded-md px-3 py-1.5 font-medium transition-colors"
              :class="deviceScope === 'mine' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
              @click="handleShowMyDevices"
            >
              {{ t('settings.ereader.myDevices') }}
            </button>
            <button
              type="button"
              class="rounded-md px-3 py-1.5 font-medium transition-colors"
              :class="deviceScope === 'all' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
              @click="handleShowAllDevices"
            >
              {{ t('settings.ereader.allUsersDevices') }}
            </button>
          </div>
        </div>

        <div v-if="devices.length === 0" class="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          {{ t('settings.ereader.noDevices') }}
        </div>

        <ul v-else class="divide-y divide-border rounded-lg border border-border">
          <li v-for="device in devices" :key="device.id" class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div class="flex items-start gap-3">
              <Tablet class="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
              <div class="space-y-0.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium text-foreground">{{ device.name }}</span>
                  <span v-if="device.username" class="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                    {{ device.username }}
                  </span>
                </div>
                <div class="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span>{{ t('settings.ereader.pairedAt', { date: formatDate(device.createdAt) }) }}</span>
                  <span>{{ t('settings.ereader.lastUsedAt', { date: formatDate(device.lastUsedAt) }) }}</span>
                  <span>{{ t('settings.ereader.expiresAt', { date: formatDate(device.expiresAt) }) }}</span>
                </div>
              </div>
            </div>

            <Button
              variant="outline"
              size="sm"
              class="shrink-0 text-destructive hover:text-destructive"
              :disabled="revokingDeviceId === device.id"
              @click="handleRevokeDevice(device)"
            >
              <Trash2 class="mr-1.5 h-3.5 w-3.5" />
              {{ t('settings.ereader.revokeButton') }}
            </Button>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>
