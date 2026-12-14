import {
  GM_getValue,
  GM_setValue,
  GM_registerMenuCommand,
} from 'vite-plugin-monkey/dist/client';

export const DEFAULT_NEON_MODEL_ID = 'e6fa609c3fa255c0';
export const DEFAULT_NEON_CATEGORY = 3;
export const DEFAULT_AUTO_REFRESH_MINUTES = 120;

export interface SuiteConfig {
  autoAllowEnabled: boolean;
  guardEnabled: boolean;
  blockReason5: boolean;
  forceNeonOnSend: boolean;
  neonModelId: string;
  neonCategory: number;
  autoRefreshEnabled: boolean;
  autoRefreshIntervalMinutes: number;
  uploadShortcutEnabled: boolean;
  forceEditEnabled: boolean;
  lockedModelId: string | null;
  lockedCategory: string | number | null;
}

export const STORAGE_KEYS = {
  autoAllowEnabled: 'autoAllowEnabled',
  guardEnabled: 'guard_enabled',
  blockReason5: 'block_reason_5',
  forceNeonOnSend: 'force_neon_on_send',
  neonModelId: 'neon_model_id',
  neonCategory: 'neon_category',
  autoRefreshEnabled: 'auto_refresh_enabled',
  autoRefreshIntervalMinutes: 'auto_refresh_interval_minutes',
  uploadShortcutEnabled: 'upload_shortcut_enabled',
  forceEditEnabled: 'force_edit_enabled',
  lockedModelId: 'locked_model_id',
  lockedCategory: 'locked_category',
} as const;

export function loadConfig(): SuiteConfig {
  const savedNeonId = GM_getValue<string>(STORAGE_KEYS.neonModelId, DEFAULT_NEON_MODEL_ID);
  const savedNeonCat = GM_getValue<number>(STORAGE_KEYS.neonCategory, DEFAULT_NEON_CATEGORY);
  const savedRefreshMin = GM_getValue<number>(
    STORAGE_KEYS.autoRefreshIntervalMinutes,
    DEFAULT_AUTO_REFRESH_MINUTES
  );
  return {
    autoAllowEnabled: GM_getValue<boolean>(STORAGE_KEYS.autoAllowEnabled, true),
    guardEnabled: GM_getValue<boolean>(STORAGE_KEYS.guardEnabled, true),
    blockReason5: GM_getValue<boolean>(STORAGE_KEYS.blockReason5, false),
    forceNeonOnSend: GM_getValue<boolean>(STORAGE_KEYS.forceNeonOnSend, true),
    neonModelId:
      typeof savedNeonId === 'string' && savedNeonId.length > 0
        ? savedNeonId
        : DEFAULT_NEON_MODEL_ID,
    neonCategory:
      typeof savedNeonCat === 'number' && Number.isFinite(savedNeonCat)
        ? savedNeonCat
        : DEFAULT_NEON_CATEGORY,
    autoRefreshEnabled: GM_getValue<boolean>(STORAGE_KEYS.autoRefreshEnabled, true),
    autoRefreshIntervalMinutes:
      typeof savedRefreshMin === 'number' &&
      Number.isFinite(savedRefreshMin) &&
      savedRefreshMin >= 5 &&
      savedRefreshMin <= 1440
        ? Math.round(savedRefreshMin)
        : DEFAULT_AUTO_REFRESH_MINUTES,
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
