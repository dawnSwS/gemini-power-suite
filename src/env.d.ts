/// <reference types="vite/client" />

export interface GeminiWindow extends Window {
  XMLHttpRequest: typeof XMLHttpRequest;
  default_BardChatUi?: Record<string, unknown> & {
    __geminiPowerSuiteProxied?: boolean;
  };
  WIZ_global_data?: Record<string, unknown>;
  __GEMINI_BLOCKER__?: {
    status: () => Record<string, unknown>;
    toggle: () => void;
    setBlockReason5: (v: boolean) => void;
    setForceNeonOnSend: (v: boolean) => void;
    exportLogs: () => string;
    exportSnapshots: () => string;
    clearSnapshots: () => void;
  };
  __GEMINI_POWER_SUITE__?: {
    version: string;
    modules: Record<string, boolean>;
    blocker?: GeminiWindow['__GEMINI_BLOCKER__'];
    autoRefresh?: {
      status: () => Record<string, unknown>;
      postpone: (minutes?: number) => void;
      triggerNow: () => void;
    };
  };
}

declare global {
  const __DEBUG__: boolean;
  interface Element {
    __ngContext__?: unknown;
  }
}
