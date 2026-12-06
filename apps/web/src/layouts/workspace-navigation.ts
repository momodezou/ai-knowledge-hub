import type { InjectionKey, ShallowRef } from 'vue'

export const confirmWorkspaceLeave: InjectionKey<ShallowRef<(() => boolean) | undefined>> =
  Symbol('confirmWorkspaceLeave')
