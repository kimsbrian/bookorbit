<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { BookOpen, ShieldAlert } from '@lucide/vue'
import type { EreaderSettings } from '@bookorbit/types'

import { Button } from '@/components/ui/button'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import { api } from '@/lib/api'
import EreaderPairCard from './components/EreaderPairCard.vue'

const { t } = useI18n()
const router = useRouter()
const { hasPermission } = usePermissions()

const canManageSettings = computed(() => hasPermission('manage_app_settings'))

const loadingSettings = ref(true)
const settings = ref<EreaderSettings | null>(null)
const loadError = ref<string | null>(null)

onMounted(async () => {
  try {
    const res = await api('/api/v1/ereader-portal/settings')
    if (res.ok) {
      settings.value = await res.json()
    }
  } catch {
    loadError.value = t('ereader.pair.loadFailed')
  } finally {
    loadingSettings.value = false
  }
})

function handleGoToSettings() {
  void router.push({ name: 'settings-ereader' })
}
</script>

<template>
  <div class="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-6 sm:px-6 sm:py-12">
    <div class="flex items-start gap-3.5">
      <div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <BookOpen :size="20" />
      </div>
      <div class="space-y-1">
        <h1 class="settings-heading">{{ t('ereader.pair.title') }}</h1>
        <p class="settings-subtitle">{{ t('ereader.pair.subtitle') }}</p>
      </div>
    </div>

    <div v-if="loadingSettings" class="settings-loading-state">
      {{ t('common.loading') }}
    </div>

    <p v-else-if="loadError" role="alert" class="settings-error-state">
      {{ loadError }}
    </p>

    <div v-else-if="settings && !settings.enabled" class="settings-card">
      <div class="space-y-4 p-5 sm:p-6">
        <div class="flex items-start gap-3 text-sm text-foreground">
          <ShieldAlert :size="18" class="mt-0.5 shrink-0 text-muted-foreground" />
          <div class="space-y-1">
            <p class="settings-label">{{ t('ereader.pair.disabledTitle') }}</p>
            <p class="settings-hint settings-prose">{{ t('ereader.pair.disabledDescription') }}</p>
          </div>
        </div>
        <Button v-if="canManageSettings" variant="outline" size="lg" class="h-11 w-full" @click="handleGoToSettings">
          {{ t('ereader.pair.openSettings') }}
        </Button>
      </div>
    </div>

    <div v-else class="settings-card">
      <div class="p-5 sm:p-6">
        <EreaderPairCard :show-manage-link="true" @manage-devices="handleGoToSettings" />
      </div>
    </div>
  </div>
</template>
