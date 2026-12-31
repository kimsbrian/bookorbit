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
  <div v-if="outcome === 'approved'" class="space-y-4">
    <div class="flex flex-col items-center gap-3 rounded-lg border border-border bg-muted/30 p-5 text-center">
      <CheckCircle2 class="h-9 w-9 text-primary" />
      <h4 class="text-base font-semibold text-foreground">{{ t('ereader.pair.approvedHeading') }}</h4>
      <p class="text-sm text-muted-foreground">
        {{ t('ereader.pair.approvedBody', { device: approvedDeviceName }) }}
      </p>
    </div>
    <div class="flex flex-col gap-2 sm:flex-row">
      <Button v-if="showManageLink" class="flex-1" @click="handleManageDevices">
        {{ t('ereader.pair.manageDevices') }}
      </Button>
      <Button variant="outline" class="flex-1" @click="handleReset">
        {{ t('ereader.pair.pairAnother') }}
      </Button>
    </div>
  </div>

  <div v-else-if="outcome === 'denied'" class="space-y-4">
    <div class="flex flex-col items-center gap-3 rounded-lg border border-border bg-muted/30 p-5 text-center">
      <XCircle class="h-9 w-9 text-muted-foreground" />
      <h4 class="text-base font-semibold text-foreground">{{ t('ereader.pair.deniedHeading') }}</h4>
      <p class="text-sm text-muted-foreground">{{ t('ereader.pair.deniedBody') }}</p>
    </div>
    <Button variant="outline" class="w-full" @click="handleReset">
      {{ t('ereader.pair.enterAnotherCode') }}
    </Button>
  </div>

  <div v-else-if="lookupResult" class="space-y-4">
    <div class="rounded-lg border border-border bg-muted/30 p-4">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {{ t('ereader.pair.codeLabel') }}
        </span>
        <span class="font-mono text-lg font-semibold tracking-wider text-foreground">
          {{ lookupResult.code }}
        </span>
      </div>
      <div v-if="lookupResult.userAgentHint" class="mt-2 flex items-center gap-2 text-sm text-muted-foreground">
        <Tablet class="h-4 w-4 shrink-0" />
        <span>{{ lookupResult.userAgentHint }}</span>
      </div>
    </div>

    <div class="space-y-2">
      <label for="ereader-device-name" class="block text-sm font-medium text-foreground">
        {{ t('ereader.pair.deviceNameLabel') }}
      </label>
      <input
        id="ereader-device-name"
        v-model="deviceName"
        type="text"
        maxlength="100"
        class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50"
        :placeholder="t('ereader.pair.deviceNamePlaceholder')"
      />
      <p class="text-xs text-muted-foreground">{{ t('ereader.pair.approvalNotice') }}</p>
    </div>

    <p v-if="errorMessage" role="alert" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {{ errorMessage }}
    </p>

    <div class="flex flex-col gap-2 sm:flex-row">
      <Button class="flex-1" :disabled="submittingDecision" @click="handleApprove">
        {{ t('ereader.pair.approveButton') }}
      </Button>
      <Button variant="outline" class="flex-1" :disabled="submittingDecision" @click="handleDeny">
        {{ t('ereader.pair.denyButton') }}
      </Button>
    </div>

    <button type="button" class="w-full text-center text-xs text-muted-foreground underline-offset-4 hover:underline" @click="handleReset">
      {{ t('ereader.pair.useDifferentCode') }}
    </button>
  </div>

  <form v-else class="space-y-4" @submit.prevent="handleLookup">
    <div class="space-y-2">
      <label for="ereader-code-input" class="block text-sm font-medium text-foreground">
        {{ t('ereader.pair.codeLabel') }}
      </label>
      <div class="flex flex-col gap-2 sm:flex-row">
        <input
          id="ereader-code-input"
          v-model="codeInput"
          type="text"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          maxlength="16"
          class="flex-1 rounded-md border border-input bg-background px-4 py-2.5 text-center font-mono text-xl font-semibold uppercase tracking-[0.2em] text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary/50"
          placeholder="XXXX-XXXX"
        />
        <Button type="submit" class="sm:min-w-28" :disabled="!canLookup">
          {{ lookingUp ? t('ereader.pair.checking') : t('ereader.pair.continueButton') }}
        </Button>
      </div>
      <p class="text-xs text-muted-foreground">{{ t('ereader.pair.codeHelp') }}</p>
    </div>

    <p v-if="errorMessage" role="alert" class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {{ errorMessage }}
    </p>
  </form>
</template>
