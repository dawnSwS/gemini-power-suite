import { saveConfigValue, type SuiteConfig } from '../../core/config';
import { createLogger } from '../../core/logger';

export interface AutoRefreshHandle {
  status: () => {
    enabled: boolean;
    intervalMinutes: number;
    startedAt: string;
    nextRefreshAt: string;
    remainingSeconds: number;
    deferredReason: string | null;
  };
  postpone: (minutes?: number) => void;
  triggerNow: () => void;
}

const CHECK_INTERVAL_MS = 30_000;
const COUNTDOWN_SECONDS = 10;
const RECENT_INPUT_GRACE_MS = 60_000;
const TOAST_ID = 'gps-auto-refresh-toast';

const logger = createLogger('AutoRefresh', false);

function hasActiveUnsentDraft(lastInputTs: number): boolean {
  if (Date.now() - lastInputTs > RECENT_INPUT_GRACE_MS) return false;
  try {
    const editors = document.querySelectorAll<HTMLElement>(
      'rich-textarea .ql-editor, div[contenteditable="true"][role="textbox"], textarea'
    );
    for (const el of editors) {
      const text =
        el instanceof HTMLTextAreaElement ? el.value : (el.textContent ?? '');
      if (text.trim().length > 0) return true;
    }
  } catch {
    // ignore DOM errors
  }
  return false;
}

export function initAutoRefresh(config: SuiteConfig): AutoRefreshHandle {
  const startedAtMs = Date.now();
  const intervalMs = Math.max(5, config.autoRefreshIntervalMinutes) * 60_000;
  let nextRefreshAtMs = startedAtMs + intervalMs;
  let lastInputTs = 0;
  let deferredReason: string | null = null;
  let countdownTimer: number | null = null;
  let countdownRemaining = 0;

  function clearToast(): void {
    if (countdownTimer !== null) {
      window.clearInterval(countdownTimer);
      countdownTimer = null;
    }
    const existing = document.getElementById(TOAST_ID);
    if (existing) existing.remove();
  }

  function postpone(minutes = 30): void {
    const safeMin = Math.max(1, Math.round(minutes));
    nextRefreshAtMs = Date.now() + safeMin * 60_000;
    deferredReason = null;
    clearToast();
    logger.log(`已顺延定时刷新 ${safeMin} 分钟`);
  }

  function triggerNow(): void {
    clearToast();
    logger.log('执行定时页面刷新以释放内存并重连会话');
    window.location.reload();
  }

  function showCountdownToast(isDeferredForInput: boolean): void {
    try {
      const parent = document.body || document.documentElement;
      if (!parent) return;

      clearToast();

      const box = document.createElement('div');
      box.id = TOAST_ID;
      box.style.cssText = [
        'position:fixed',
        'right:20px',
        'bottom:20px',
        'z-index:2147483645',
        'max-width:340px',
        'padding:12px 14px',
        'border-radius:12px',
        'background:rgba(28,28,32,0.95)',
        'color:#f3f4f6',
        'border:1px solid rgba(96,165,250,0.55)',
        'box-shadow:0 10px 28px rgba(0,0,0,0.42)',
        'font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
        'backdrop-filter:blur(8px)',
      ].join(';');

      const title = document.createElement('div');
      title.style.cssText = 'font-weight:600;color:#93c5fd;margin-bottom:6px;';
      title.textContent = isDeferredForInput
        ? '⏸️ 定时刷新已暂缓（检测到正在输入）'
        : '🔄 定时自动刷新即将执行';

      const msg = document.createElement('div');
      msg.style.cssText = 'color:#e5e7eb;margin-bottom:10px;';

      if (isDeferredForInput) {
        msg.textContent = `已运行满 ${config.autoRefreshIntervalMinutes} 分钟，检测到输入框有未发送内容，清空或发送后将自动刷新。`;
      } else {
        countdownRemaining = COUNTDOWN_SECONDS;
        msg.textContent = `页面已运行满 ${config.autoRefreshIntervalMinutes} 分钟，${countdownRemaining} 秒后自动刷新以释放内存并恢复对话连接。`;
        countdownTimer = window.setInterval(() => {
          countdownRemaining -= 1;
          if (countdownRemaining <= 0) {
            triggerNow();
            return;
          }
          msg.textContent = `页面已运行满 ${config.autoRefreshIntervalMinutes} 分钟，${countdownRemaining} 秒后自动刷新以释放内存并恢复对话连接。`;
        }, 1000);
      }

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

      const postponeBtn = document.createElement('button');
      postponeBtn.type = 'button';
      postponeBtn.textContent = '顺延 30 分钟';
      postponeBtn.style.cssText =
        'background:rgba(255,255,255,0.12);color:#e5e7eb;border:none;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer;';
      postponeBtn.onclick = () => postpone(30);

      const nowBtn = document.createElement('button');
      nowBtn.type = 'button';
      nowBtn.textContent = '立即刷新';
      nowBtn.style.cssText =
        'background:#3b82f6;color:#ffffff;border:none;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;';
      nowBtn.onclick = () => triggerNow();

      actions.append(postponeBtn, nowBtn);
      box.append(title, msg, actions);
      parent.appendChild(box);
    } catch {
      if (!isDeferredForInput) triggerNow();
    }
  }

  function checkAndRefresh(): void {
    if (!config.autoRefreshEnabled) return;
    if (Date.now() < nextRefreshAtMs) return;
    if (countdownTimer !== null) return;

    if (hasActiveUnsentDraft(lastInputTs)) {
      deferredReason = 'active_unsent_draft';
      if (!document.getElementById(TOAST_ID)) {
        showCountdownToast(true);
      }
      return;
    }

    deferredReason = null;
    if (document.hidden) {
      triggerNow();
      return;
    }
    showCountdownToast(false);
  }

  const onInputActivity = (): void => {
    lastInputTs = Date.now();
  };

  if (config.autoRefreshEnabled) {
    document.addEventListener('input', onInputActivity, true);
    document.addEventListener('keydown', onInputActivity, true);
    document.addEventListener('visibilitychange', checkAndRefresh);

    const pollTimer = window.setInterval(checkAndRefresh, CHECK_INTERVAL_MS);
    window.addEventListener(
      'beforeunload',
      () => {
        window.clearInterval(pollTimer);
        clearToast();
        document.removeEventListener('input', onInputActivity, true);
        document.removeEventListener('keydown', onInputActivity, true);
        document.removeEventListener('visibilitychange', checkAndRefresh);
      },
      { once: true }
    );
  }

  return {
    status: () => ({
      enabled: config.autoRefreshEnabled,
      intervalMinutes: config.autoRefreshIntervalMinutes,
      startedAt: new Date(startedAtMs).toISOString(),
      nextRefreshAt: new Date(nextRefreshAtMs).toISOString(),
      remainingSeconds: Math.max(0, Math.round((nextRefreshAtMs - Date.now()) / 1000)),
      deferredReason,
    }),
    postpone,
    triggerNow,
  };
}

export function promptAutoRefreshInterval(config: SuiteConfig): void {
  const input = window.prompt(
    '请输入定时自动刷新间隔（单位：分钟，范围 5 ~ 1440，默认 120 分钟 = 2 小时）：',
    String(config.autoRefreshIntervalMinutes)
  );
  if (input === null) return;
  const parsed = Math.round(Number(input.trim()));
  if (!Number.isFinite(parsed) || parsed < 5 || parsed > 1440) {
    window.alert('请输入 5 到 1440 之间的有效整数分钟数。');
    return;
  }
  config.autoRefreshIntervalMinutes = parsed;
  saveConfigValue('autoRefreshIntervalMinutes', parsed);
  window.location.reload();
}
