import { registerWizPatcher } from '../../core/wiz-data';
import { createLogger } from '../../core/logger';

const FLAG_ID = '45835362';
const TARGET_KEY = 'TSDtV';
const logger = createLogger('UploadShortcut', false);

function patchFlagJsonString(raw: string): string {
  if (!raw.includes(FLAG_ID)) return raw;
  try {
    const parsed = JSON.parse(raw) as { flags?: Record<string, unknown> };
    if (parsed && typeof parsed === 'object' && parsed.flags && FLAG_ID in parsed.flags) {
      parsed.flags[FLAG_ID] = true;
      return JSON.stringify(parsed);
    }
  } catch {
    // 忽略非标准 JSON 字符串
  }
  return raw;
}

function patchWizGlobalData(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data[TARGET_KEY] === 'string') {
    const patched = patchFlagJsonString(data[TARGET_KEY] as string);
    if (patched !== data[TARGET_KEY]) {
      data[TARGET_KEY] = patched;
      __DEBUG__ && logger.log(`已开启上传快捷键 Flag (${FLAG_ID})`);
      return data;
    }
  }

  // 兜底：若未来 TSDtV 字段名变更，扫描包含目标 Flag ID 的字符串字段
  for (const key of Object.keys(data)) {
    const val = data[key];
    if (typeof val === 'string' && val.includes(FLAG_ID)) {
      const patched = patchFlagJsonString(val);
      if (patched !== val) {
        data[key] = patched;
        __DEBUG__ && logger.log(`通过兜底字段 ${key} 开启上传快捷键 Flag (${FLAG_ID})`);
        break;
      }
    }
  }

  return data;
}

export function initUploadShortcut(enabled: boolean): void {
  if (!enabled) return;
  registerWizPatcher(patchWizGlobalData);
}
