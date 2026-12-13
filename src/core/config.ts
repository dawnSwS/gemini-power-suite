import {
  GM_getValue,
  GM_setValue,
  GM_registerMenuCommand,
} from 'vite-plugin-monkey/dist/client';

export interface SuiteConfig {
  autoAllowEnabled: boolean;
  guardEnabled: boolean;
  blockReason5: boolean;
  uploadShortcutEnabled: boolean;
  forceEditEnabled: boolean;
  lockedModelId: string | null;
  lockedCategory: string | number | null;
}

export const STORAGE_KEYS = {
  autoAllowEnabled: 'autoAllowEnabled',
  guardEnabled: 'guard_enabled',
  blockReason5: 'block_reason_5',
  uploadShortcutEnabled: 'upload_shortcut_enabled',
  forceEditEnabled: 'force_edit_enabled',
  lockedModelId: 'locked_model_id',
  lockedCategory: 'locked_category',
} as const;

export function loadConfig(): SuiteConfig {
  return {
    autoAllowEnabled: GM_getValue<boolean>(STORAGE_KEYS.autoAllowEnabled, true),
    guardEnabled: GM_getValue<boolean>(STORAGE_KEYS.guardEnabled, true),
    blockReason5: GM_getValue<boolean>(STORAGE_KEYS.blockReason5, false),
    uploadShortcutEnabled: GM_getValue<boolean>(STORAGE_KEYS.uploadShortcutEnabled, true),
    forceEditEnabled: GM_getValue<boolean>(STORAGE_KEYS.forceEditEnabled, true),
    lockedModelId: GM_getValue<string | null>(STORAGE_KEYS.lockedModelId, null),
    lockedCategory: GM_getValue<string | number | null>(STORAGE_KEYS.lockedCategory, null),
  };
}

export function saveConfigValue<K extends keyof typeof STORAGE_KEYS>(
  key: K,
  value: unknown
): void {
  GM_setValue(STORAGE_KEYS[key], value);
}

export function registerMenu(label: string, onClick: () => void): void {
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand(label, onClick);
  }
}
