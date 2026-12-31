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
  <div class="mx-auto flex w-full max-w-lg flex-col gap-6 px-4 py-8 sm:py-12">
    <div class="rounded-xl border border-border bg-card p-6 shadow-sm sm:p-8">
      <div class="mb-6 flex items-center gap-3">
        <div class="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <BookOpen class="h-6 w-6" />
        </div>
        <div>
          <h1 class="text-xl font-semibold text-foreground">{{ t('ereader.pair.title') }}</h1>
          <p class="text-sm text-muted-foreground">{{ t('ereader.pair.subtitle') }}</p>
        </div>
      </div>

      <div v-if="loadingSettings" class="py-8 text-center text-sm text-muted-foreground">
        {{ t('common.loading') }}
      </div>

      <p v-else-if="loadError" role="alert" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        {{ loadError }}
      </p>

      <div v-else-if="settings && !settings.enabled" class="space-y-4">
        <div class="flex items-start gap-3 rounded-lg border border-border bg-muted/40 p-4 text-sm text-foreground">
          <ShieldAlert class="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
          <div class="space-y-1">
            <p class="font-medium">{{ t('ereader.pair.disabledTitle') }}</p>
            <p class="text-muted-foreground">{{ t('ereader.pair.disabledDescription') }}</p>
          </div>
        </div>
        <Button v-if="canManageSettings" variant="outline" class="w-full" @click="handleGoToSettings">
          {{ t('ereader.pair.openSettings') }}
        </Button>
      </div>

      <EreaderPairCard v-else :show-manage-link="true" @manage-devices="handleGoToSettings" />
    </div>
  </div>
</template>
