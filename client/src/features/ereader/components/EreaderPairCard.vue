<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckCircle2, Tablet, XCircle } from '@lucide/vue'
import { toast } from 'vue-sonner'
import type { EreaderPairingLookupResponse } from '@bookorbit/types'

import { Button } from '@/components/ui/button'
import { api } from '@/lib/api'

defineProps<{
  showManageLink?: boolean
}>()

const emit = defineEmits<{
  approved: [deviceName: string]
  manageDevices: []
}>()

const { t } = useI18n()

const codeInput = ref('')
const deviceName = ref('')
const lookupResult = ref<EreaderPairingLookupResponse | null>(null)
const lookingUp = ref(false)
const submittingDecision = ref(false)
const errorMessage = ref<string | null>(null)
const outcome = ref<'none' | 'approved' | 'denied'>('none')
const approvedDeviceName = ref('')

const canLookup = computed(() => {
  const cleaned = codeInput.value.replace(/[\s-]+/g, '')
  return cleaned.length === 8 && !lookingUp.value
})

async function handleLookup() {
  if (!canLookup.value) return
  errorMessage.value = null
  lookingUp.value = true
  try {
    const res = await api('/api/v1/ereader-portal/pair/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: codeInput.value.trim() }),
    })
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}))
      errorMessage.value = typeof payload.message === 'string' ? payload.message : t('ereader.pair.codeNotFound')
      return
    }
    const found: EreaderPairingLookupResponse = await res.json()
    if (found.status !== 'pending') {
      errorMessage.value = t('ereader.pair.codeAlreadyUsed')
      return
    }
    lookupResult.value = found
    deviceName.value = found.suggestedName
  } catch {
    errorMessage.value = t('ereader.pair.lookupFailed')
  } finally {
    lookingUp.value = false
  }
}

async function handleApprove() {
  if (!lookupResult.value || submittingDecision.value) return
  errorMessage.value = null
  submittingDecision.value = true
  try {
    const res = await api('/api/v1/ereader-portal/pair/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: lookupResult.value.code,
        deviceName: deviceName.value.trim() || undefined,
      }),
    })
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}))
      errorMessage.value = typeof payload.message === 'string' ? payload.message : t('ereader.pair.approveFailed')
      return
    }
    const data = await res.json()
    approvedDeviceName.value = data.deviceName ?? deviceName.value.trim()
    outcome.value = 'approved'
    lookupResult.value = null
    toast.success(t('ereader.pair.approvedToast'))
    emit('approved', approvedDeviceName.value)
  } catch {
    errorMessage.value = t('ereader.pair.approveFailed')
  } finally {
    submittingDecision.value = false
  }
}

async function handleDeny() {
  if (!lookupResult.value || submittingDecision.value) return
  errorMessage.value = null
  submittingDecision.value = true
  try {
    const res = await api('/api/v1/ereader-portal/pair/deny', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: lookupResult.value.code }),
    })
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}))
      errorMessage.value = typeof payload.message === 'string' ? payload.message : t('ereader.pair.denyFailed')
      return
    }
    outcome.value = 'denied'
    lookupResult.value = null
    toast.success(t('ereader.pair.deniedToast'))
  } catch {
    errorMessage.value = t('ereader.pair.denyFailed')
  } finally {
    submittingDecision.value = false
  }
}

function handleReset() {
  lookupResult.value = null
  codeInput.value = ''
  deviceName.value = ''
  errorMessage.value = null
  outcome.value = 'none'
  approvedDeviceName.value = ''
}

function handleManageDevices() {
  emit('manageDevices')
}
</script>

<template>
  <div v-if="outcome === 'approved'" class="space-y-5">
    <div class="flex flex-col items-center gap-3 rounded-lg border border-border bg-muted/30 p-5 text-center sm:p-6">
      <CheckCircle2 :size="32" class="text-primary" />
      <p class="settings-label">{{ t('ereader.pair.approvedHeading') }}</p>
      <p class="settings-hint settings-prose">
        {{ t('ereader.pair.approvedBody', { device: approvedDeviceName }) }}
      </p>
    </div>
    <div class="flex flex-col gap-2.5 sm:flex-row">
      <Button v-if="showManageLink" size="lg" class="h-11 w-full sm:flex-1" @click="handleManageDevices">
        {{ t('ereader.pair.manageDevices') }}
      </Button>
      <Button variant="outline" size="lg" class="h-11 w-full sm:flex-1" @click="handleReset">
        {{ t('ereader.pair.pairAnother') }}
      </Button>
    </div>
  </div>

  <div v-else-if="outcome === 'denied'" class="space-y-5">
    <div class="flex flex-col items-center gap-3 rounded-lg border border-border bg-muted/30 p-5 text-center sm:p-6">
      <XCircle :size="32" class="text-muted-foreground" />
      <p class="settings-label">{{ t('ereader.pair.deniedHeading') }}</p>
      <p class="settings-hint settings-prose">{{ t('ereader.pair.deniedBody') }}</p>
    </div>
    <Button variant="outline" size="lg" class="h-11 w-full" @click="handleReset">
      {{ t('ereader.pair.enterAnotherCode') }}
    </Button>
  </div>

  <div v-else-if="lookupResult" class="space-y-5">
    <div class="space-y-2 rounded-lg border border-border bg-muted/30 p-4">
      <div class="flex items-center justify-between gap-3">
        <span class="settings-group-label mb-0">{{ t('ereader.pair.codeLabel') }}</span>
        <span class="font-mono text-lg font-semibold tracking-[0.15em] text-foreground">
          {{ lookupResult.code }}
        </span>
      </div>
      <div v-if="lookupResult.userAgentHint" class="flex items-center gap-2 text-xs text-muted-foreground">
        <Tablet :size="14" class="shrink-0" />
        <span>{{ lookupResult.userAgentHint }}</span>
      </div>
    </div>

    <div>
      <label for="ereader-device-name" class="settings-label mb-2 block">
        {{ t('ereader.pair.deviceNameLabel') }}
      </label>
      <input
        id="ereader-device-name"
        v-model="deviceName"
        type="text"
        maxlength="100"
        class="input-field h-11 w-full text-base sm:text-sm"
        :placeholder="t('ereader.pair.deviceNamePlaceholder')"
      />
      <p class="settings-hint settings-prose mt-2">{{ t('ereader.pair.approvalNotice') }}</p>
    </div>

    <p v-if="errorMessage" role="alert" class="settings-error-state">
      {{ errorMessage }}
    </p>

    <div class="space-y-2.5">
      <div class="flex flex-col gap-2.5 sm:flex-row">
        <Button size="lg" class="h-11 w-full sm:flex-1" :disabled="submittingDecision" @click="handleApprove">
          {{ t('ereader.pair.approveButton') }}
        </Button>
        <Button variant="outline" size="lg" class="h-11 w-full sm:flex-1" :disabled="submittingDecision" @click="handleDeny">
          {{ t('ereader.pair.denyButton') }}
        </Button>
      </div>

      <Button type="button" variant="ghost" class="h-10 w-full text-muted-foreground" @click="handleReset">
        {{ t('ereader.pair.useDifferentCode') }}
      </Button>
    </div>
  </div>

  <form v-else class="space-y-4" @submit.prevent="handleLookup">
    <div>
      <label for="ereader-code-input" class="settings-label mb-2 block">
        {{ t('ereader.pair.codeLabel') }}
      </label>
      <div class="flex flex-col gap-3 sm:flex-row sm:items-stretch">
        <input
          id="ereader-code-input"
          v-model="codeInput"
          type="text"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          maxlength="16"
          class="input-field h-12 w-full text-center font-mono text-lg font-semibold uppercase tracking-[0.22em] sm:flex-1"
          placeholder="XXXX-XXXX"
        />
        <Button type="submit" size="lg" class="h-12 w-full sm:w-auto sm:min-w-32" :disabled="!canLookup">
          {{ lookingUp ? t('ereader.pair.checking') : t('ereader.pair.continueButton') }}
        </Button>
      </div>
      <p class="settings-hint mt-2.5">{{ t('ereader.pair.codeHelp') }}</p>
    </div>

    <p v-if="errorMessage" role="alert" class="settings-error-state">
      {{ errorMessage }}
    </p>
  </form>
</template>
