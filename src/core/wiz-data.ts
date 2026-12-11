import { pageWin } from './window';
import { createLogger } from './logger';

export type WizPatcher = (data: Record<string, unknown>) => Record<string, unknown>;

const logger = createLogger('WizData');
const patchers: WizPatcher[] = [];
let installed = false;
let wizRef: Record<string, unknown> | undefined;

function applyPatchers(data: Record<string, unknown>): Record<string, unknown> {
  if (!data || typeof data !== 'object') return data;
  let current = data;
  for (const patcher of patchers) {
    try {
      current = patcher(current) || current;
    } catch (err) {
      __DEBUG__ && logger.warn('执行 WIZ_global_data 补丁失败:', err);
    }
  }
  return current;
}

function ensureInstalled(): void {
  if (installed) return;
  installed = true;

  if (pageWin.WIZ_global_data && typeof pageWin.WIZ_global_data === 'object') {
    wizRef = applyPatchers(pageWin.WIZ_global_data);
  }

  try {
    Object.defineProperty(pageWin, 'WIZ_global_data', {
      configurable: true,
      enumerable: true,
      get() {
        return wizRef;
      },
      set(val: Record<string, unknown>) {
        wizRef = applyPatchers(val);
      },
    });
  } catch (err) {
    __DEBUG__ && logger.warn('劫持 WIZ_global_data 失败:', err);
  }
}

export function registerWizPatcher(patcher: WizPatcher): void {
  patchers.push(patcher);
  if (installed && wizRef) {
    wizRef = patcher(wizRef) || wizRef;
  } else {
    ensureInstalled();
  }
}

export function getWizGlobalData(): Record<string, unknown> {
  return (wizRef || pageWin.WIZ_global_data || {}) as Record<string, unknown>;
}
