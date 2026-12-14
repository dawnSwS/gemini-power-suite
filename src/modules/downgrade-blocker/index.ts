import { saveConfigValue, type SuiteConfig } from '../../core/config';
import { pageWin } from '../../core/window';
import { onNamespaceExport, type NamespaceObj } from '../../core/bard-namespace';
import {
  patchClientInfoBin,
  rewriteProcessSessionBody,
  rewriteProcessSessionUrlHeaders,
} from './proto-patcher';
import {
  clearMismatchSnapshots,
  downloadJsonFile,
  extractLatestTurnModel,
  loadMismatchSnapshots,
  saveMismatchSnapshot,
  showMismatchToast,
  type ForensicSnapshot,
  type RpcTraceEntry,
  type TurnModelObservation,
} from './mismatch-monitor';

interface ModelInfo {
  id: string;
  title: string;
  category: string | number | null;
}

interface BlockerLogEntry {
  ts: string;
  type: string;
  detail: unknown;
  stack?: string[];
}

type HookedFn = Function & { __gb_hooked?: boolean };
type ExtendedXhr = XMLHttpRequest & {
  __gb_url?: string;
  __gb_method?: string;
  __gb_modelHint?: string | null;
  __gb_isVxUbXb?: boolean;
};

const ARROW_CALL_RE = /\.[a-zA-Z0-9_$]+\(\(\)=>/;
const LVE_QUOTA_RE =
  /\.some\([a-zA-Z0-9_$]+=>\{if\([^)]+\([a-zA-Z0-9_$]+\.[a-zA-Z0-9_$]+\(\)\)!==[a-zA-Z0-9_$]+\)return!1;if\(![a-zA-Z0-9_$]+\)return!0;[\s\S]{0,80}\.call\(/;
const MODEL_ID_HEX_RE = /^[0-9a-f]{16}$/i;
const NEON_NAME_RE = /neon/i;
const RPC_IDS_RE = /[?&]rpcids=([^&]+)/;
const VXUBXB_ENTRY_RE = /\["wrb\.fr","VxUbXb",".*?",null,null,null,"generic"\]/;
const VXUBXB_CLEAN_ENTRY =
  '["wrb.fr","VxUbXb","[null,null,null,0,null,null,0,false,false]",null,null,null,"generic"]';

function captureStack(): string[] | undefined {
  try {
    const raw = new Error().stack;
    if (!raw) return undefined;
    return raw
      .split('\n')
      .slice(3, 15)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

export function initDowngradeBlocker(config: SuiteConfig): void {
  const state = {
    models: new Map<string, ModelInfo>(),
    hooked: new Map<string, string>(),
    props: {
      serviceClass: null as string | null,
      modeIdProp: 'u7',
      reasonProp: 'Ba',
      depthProp: 'La',
      qoaMethod: 'Qoa',
      setterMethod: 'LJ',
      uaProp: 'Ua',
    },
    logs: [] as BlockerLogEntry[],
    recentRpcs: [] as RpcTraceEntry[],
    lastSendTs: 0,
    lastObservedTurn: null as TurnModelObservation | null,
    observedResponseIds: new Set<string>(),
    alertedResponseIds: new Set<string>(),
  };

  function log(type: string, detail: unknown, trace = false): void {
    const entry: BlockerLogEntry = {
      ts: new Date().toISOString(),
      type,
      detail,
    };
    if (trace) {
      const stack = captureStack();
      if (stack && stack.length > 0) entry.stack = stack;
    }
    state.logs.push(entry);
    if (state.logs.length > 300) state.logs.shift();
    __DEBUG__ && console.log(`[GeminiBlocker][${type}]`, detail);
    if (__DEBUG__ && trace) console.trace(`[GeminiBlocker][TRACE][${type}]`);
  }

  function recordRpc(
    transport: 'xhr' | 'fetch',
    method: string,
    url: string,
    modelHint?: string | null
  ): void {
    const rpcMatch = RPC_IDS_RE.exec(url);
    const rpcids = rpcMatch ? decodeURIComponent(rpcMatch[1]) : null;
    const isTracked =
      rpcids !== null || isProcessSessionUrl(url) || isStreamGenerateUrl(url);
    if (!isTracked) return;

    let endpoint = url;
    try {
      const parsed = new URL(url, location.origin);
      endpoint = parsed.pathname;
    } catch {
      endpoint = url.split('?')[0];
    }

    state.recentRpcs.push({
      ts: new Date().toISOString(),
      transport,
      method: method.toUpperCase(),
      endpoint,
      rpcids,
      modelHint: modelHint ?? null,
    });
    if (state.recentRpcs.length > 50) state.recentRpcs.shift();
  }

  function isBlockedReason(reason: number | undefined, inQoa: number): boolean {
    if (!config.guardEnabled) return false;
    if (reason === 1) return false;
    if (reason === 5) return config.blockReason5;
    if (reason !== undefined) return true;
    if (inQoa > 0) return true;
    return false;
  }

  function recordManualSelection(curId: string, newModeId: string): void {
    if (newModeId && newModeId !== curId) {
      const info = state.models.get(newModeId);
      config.lockedModelId = newModeId;
      config.lockedCategory =
        typeof info?.category === 'string' || typeof info?.category === 'number'
          ? info.category
          : null;
      saveConfigValue('lockedModelId', config.lockedModelId);
      saveConfigValue('lockedCategory', config.lockedCategory);
      log('MANUAL_MODEL_SELECT', {
        from: curId,
        to: newModeId,
        title: info?.title,
        category: config.lockedCategory,
      });
    }
  }

  function inspectSingleModeService(cls: Function, key: string, src: string): boolean {
    if (state.props.serviceClass || !cls.prototype) return false;
    if (
      !src.includes('THINKING_LEVEL_UNSPECIFIED') ||
      !src.includes('MODE_CATEGORY_FAST') ||
      !src.includes('modeVariantId')
    ) {
      return false;
    }

    state.props.serviceClass = key;

    const qoaMatch = src.match(
      /([a-zA-Z0-9_$]+)\([a-zA-Z0-9_$]+,[a-zA-Z0-9_$]+\)\{this\.([a-zA-Z0-9_$]+)\+\+;var [a-zA-Z0-9_$]+=this\.([a-zA-Z0-9_$]+);/
    );
    if (qoaMatch) {
      state.props.qoaMethod = qoaMatch[1];
      state.props.depthProp = qoaMatch[2];
      state.props.reasonProp = qoaMatch[3];
    }

    const uaMatch = src.match(
      /this\.([a-zA-Z0-9_$]+)\.pipe\([^)]{0,60}\?this\.[a-zA-Z0-9_$]+:this\.([a-zA-Z0-9_$]+)\)/
    );
    if (uaMatch) {
      state.props.uaProp = uaMatch[1];
      state.props.modeIdProp = uaMatch[2];
    }

    const proto = cls.prototype as Record<string, unknown>;
    for (const prop of Object.getOwnPropertyNames(proto)) {
      if (prop === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || typeof desc.value !== 'function' || (desc.value as HookedFn).__gb_hooked) {
        continue;
      }

      let mSrc = '';
      try {
        mSrc = Function.prototype.toString.call(desc.value);
      } catch {
        continue;
      }
      if (mSrc.length >= 240 || !mSrc.includes('.next(void 0)')) continue;

      const modeIdMatch = mSrc.match(
        /this\.[a-zA-Z0-9_$]+\.next\(void 0\)[\s\S]*?this\.([a-zA-Z0-9_$]+)\.next\([a-zA-Z0-9_$]+\)/
      );
      if (!modeIdMatch) continue;

      state.props.setterMethod = prop;
      state.props.modeIdProp = modeIdMatch[1];

      const orig = desc.value as (this: Record<string, unknown>, id: string) => unknown;
      const symLabel = `${key}.prototype.${prop}`;
      const wrapped: HookedFn = function (this: Record<string, unknown>, newModeId: string) {
        const modeSubject = this?.[state.props.modeIdProp] as { value?: string } | undefined;
        const curId = modeSubject?.value;
        const reason = this?.[state.props.reasonProp] as number | undefined;
        const inQoa = (this?.[state.props.depthProp] as number | undefined) || 0;

        if (!curId) {
          if (
            config.guardEnabled &&
            config.lockedModelId &&
            newModeId &&
            newModeId !== config.lockedModelId &&
            isBlockedReason(reason, inQoa) &&
            (state.models.size === 0 || state.models.has(config.lockedModelId))
          ) {
            log(
              'BLOCKED_WL_INIT_OVERRIDE',
              {
                sym: symLabel,
                reason,
                inQoa,
                blockedTarget: newModeId,
                kept: config.lockedModelId,
              },
              true
            );
            return orig.call(this, config.lockedModelId);
          }
          return orig.call(this, newModeId);
        }

        const isManual = reason === 1 || (reason === undefined && inQoa === 0);
        if (isManual) {
          recordManualSelection(curId, newModeId);
          return orig.call(this, newModeId);
        }

        if (newModeId !== curId && isBlockedReason(reason, inQoa)) {
          log(
            'BLOCKED_WL_AUTO_SWITCH',
            {
              sym: symLabel,
              reason,
              inQoa,
              kept: curId,
              blockedTarget: newModeId,
              blockedTitle: state.models.get(newModeId)?.title,
            },
            true
          );
          return;
        }

        if (newModeId && newModeId !== curId) {
          log(
            'ALLOWED_WL_SWITCH',
            {
              sym: symLabel,
              reason,
              inQoa,
              from: curId,
              to: newModeId,
              toTitle: state.models.get(newModeId)?.title,
            },
            true
          );
        }

        return orig.call(this, newModeId);
      };
      wrapped.__gb_hooked = true;
      proto[prop] = wrapped;
      state.hooked.set('wL_CoreModeSetter', symLabel);
      log('HOOKED_SYMBOL', {
        role: 'wL_CoreModeSetter',
        symbol: symLabel,
        props: { ...state.props },
      });
      break;
    }

    return true;
  }

  interface FingerprintRule {
    role: string;
    match: (src: string) => boolean;
    wrap: (orig: Function, sym: string) => HookedFn;
  }

  const FINGERPRINTS: FingerprintRule[] = [
    {
      role: 'Lve_IsQuotaDisabled',
      match: (s) => s.length < 260 && LVE_QUOTA_RE.test(s),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          const result = orig.apply(this, args);
          if (config.guardEnabled && result) {
            log(
              'BLOCKED_LVE_QUOTA_CHECK',
              { sym, category: args[0], surface: args[2] },
              true
            );
            return false;
          }
          return result;
        },
    },
    {
      role: 'Lpe_QuotaFallback',
      match: (s) => s.includes('is quota-disabled. Falling back to'),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          if (config.guardEnabled) {
            log(
              'BLOCKED_LPE_QUOTA_FALLBACK',
              { sym, source: args[5], targetCat: args[2] },
              true
            );
            return false;
          }
          return orig.apply(this, args);
        },
    },
    {
      role: 'IQe_ForceFast',
      match: (s) =>
        s.length < 180 &&
        s.includes('"MODE_CATEGORY_FAST")') &&
        ARROW_CALL_RE.test(s),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          if (config.guardEnabled) {
            log('BLOCKED_IQE_FORCE_FAST', { sym }, true);
            return;
          }
          return orig.apply(this, args);
        },
    },
    {
      role: 'Vpe_ResetDefault',
      match: (s) =>
        s.length < 180 &&
        s.includes('.subscribe(') &&
        s.includes(',6)})') &&
        ARROW_CALL_RE.test(s),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          if (config.guardEnabled) {
            log('BLOCKED_VPE_RESET_DEFAULT', { sym }, true);
            return;
          }
          return orig.apply(this, args);
        },
    },
    {
      role: 'QVn_ForceUaFast',
      match: (s) =>
        s.length < 120 &&
        s.includes(`.${state.props.uaProp}.next(`) &&
        s.includes(',6,'),
      wrap: (orig, sym) =>
        function (this: unknown, svc: unknown, flag: unknown) {
          if (config.guardEnabled && flag === true) {
            log('BLOCKED_QVN_UA_FORCE_FAST', { sym }, true);
            return orig.call(this, svc, false);
          }
          return orig.call(this, svc, flag);
        },
    },
    {
      role: 'Tpe_SetByCategory',
      match: (s) =>
        s.length < 220 &&
        s.includes('.modeCategory)') &&
        s.includes('.modeVariantId)') &&
        s.includes('.next('),
      wrap: (orig, sym) =>
        function (
          this: unknown,
          svc: Record<string, unknown> | undefined,
          modeObj: { id?: string; modeCategory?: string } | undefined,
          reason: number | undefined
        ) {
          const curId = (svc?.[state.props.modeIdProp] as { value?: string } | undefined)
            ?.value;
          const inQoa = (svc?.[state.props.depthProp] as number | undefined) || 0;
          if (curId && isBlockedReason(reason, inQoa)) {
            log(
              'BLOCKED_TPE_CATEGORY_SWITCH',
              {
                sym,
                reason,
                from: curId,
                to: modeObj?.id,
                toCat: modeObj?.modeCategory,
              },
              true
            );
            return;
          }
          return orig.call(this, svc, modeObj, reason);
        },
    },
  ];

  const TOTAL_HOOK_TARGETS = FINGERPRINTS.length + 1;

  const inspectedFns = new WeakSet<Function>();

  function inspectExport(val: unknown, key: string, ns: NamespaceObj): void {
    if (state.hooked.size >= TOTAL_HOOK_TARGETS) return;
    if (typeof val !== 'function') return;
    const fn = val as HookedFn;
    if (fn.__gb_hooked || inspectedFns.has(fn)) return;
    inspectedFns.add(fn);

    let src = '';
    try {
      src = Function.prototype.toString.call(fn);
    } catch {
      return;
    }

    if (!state.props.serviceClass && src.length > 200) {
      const prevUaProp = state.props.uaProp;
      if (inspectSingleModeService(fn, key, src)) {
        // 仅当 uaProp 发生变化且尚未捕获 QVn 时，补充扫描一次已有导出
        if (state.props.uaProp !== prevUaProp && !state.hooked.has('QVn_ForceUaFast')) {
          const qvnRule = FINGERPRINTS.find((f) => f.role === 'QVn_ForceUaFast');
          if (qvnRule) {
            for (const k of Object.keys(ns)) {
              const cand = ns[k] as HookedFn | undefined;
              if (typeof cand !== 'function' || cand.__gb_hooked) continue;
              try {
                if (qvnRule.match(Function.prototype.toString.call(cand))) {
                  const wrapped = qvnRule.wrap(cand, k);
                  wrapped.__gb_hooked = true;
                  ns[k] = wrapped;
                  state.hooked.set(qvnRule.role, k);
                  log('HOOKED_SYMBOL', { role: qvnRule.role, symbol: k });
                  break;
                }
              } catch {
                // ignore
              }
            }
          }
        }
        return;
      }
    }

    for (const fp of FINGERPRINTS) {
      if (state.hooked.has(fp.role)) continue;
      if (fp.match(src)) {
        const wrapped = fp.wrap(fn, key);
        wrapped.__gb_hooked = true;
        ns[key] = wrapped;
        state.hooked.set(fp.role, key);
        log('HOOKED_SYMBOL', { role: fp.role, symbol: key });
        break;
      }
    }
  }

  // 订阅统一 Proxy 单导出增量事件：每个导出仅检查一次，全部命中后自动退订
  let unsubscribeExport: (() => void) | null = null;
  unsubscribeExport = onNamespaceExport((val, key, ns) => {
    inspectExport(val, key, ns);
    if (state.hooked.size >= TOTAL_HOOK_TARGETS) {
      unsubscribeExport?.();
    }
  });
  if (state.hooked.size >= TOTAL_HOOK_TARGETS) {
    unsubscribeExport();
  }

  // ========== 协议层解析、发送对话强制 NEON 与响应卡片模型检测 ==========
  function isRpcUrl(url: string, rpcId: string): boolean {
    return url.includes('rpcids=') && url.includes(rpcId);
  }

  function isProcessSessionUrl(url: string): boolean {
    return (
      url.includes('/v1/processSession') ||
      url.includes('GeminiWebService/ProcessSession')
    );
  }

  function isStreamGenerateUrl(url: string): boolean {
    return url.includes('StreamGenerate');
  }

  function extractBatch(raw: string, rpcId: string): unknown {
    try {
      const idx = raw.indexOf(`"wrb.fr","${rpcId}"`);
      if (idx === -1) return null;
      const s = raw.lastIndexOf('\n', idx);
      const e = raw.indexOf('\n', idx);
      const arr = JSON.parse(raw.slice(s + 1, e === -1 ? undefined : e)) as unknown[];
      const item = arr.find(
        (x): x is unknown[] => Array.isArray(x) && x[0] === 'wrb.fr' && x[1] === rpcId
      );
      return item && typeof item[2] === 'string' ? JSON.parse(item[2]) : null;
    } catch {
      return null;
    }
  }

  function isNeonModelEntry(m: unknown[]): boolean {
    const labelIndices = [1, 2, 8, 10, 16, 19];
    for (const idx of labelIndices) {
      const val = m[idx];
      if (typeof val === 'string' && NEON_NAME_RE.test(val)) {
        return true;
      }
    }
    return false;
  }

  function learnOtAQ7b(raw: string): void {
    const data = extractBatch(raw, 'otAQ7b');
    if (!Array.isArray(data) || !Array.isArray(data[15])) return;
    for (const m of data[15] as unknown[]) {
      if (Array.isArray(m) && typeof m[0] === 'string') {
        const title = String(m[2] || m[1] || m[0]);
        const category =
          typeof m[17] === 'string' || typeof m[17] === 'number' ? m[17] : null;
        state.models.set(m[0], {
          id: m[0],
          title,
          category,
        });

        if (isNeonModelEntry(m)) {
          const nextCat = typeof m[17] === 'number' ? m[17] : config.neonCategory;
          if (config.neonModelId !== m[0] || config.neonCategory !== nextCat) {
            config.neonModelId = m[0];
            config.neonCategory = nextCat;
            saveConfigValue('neonModelId', config.neonModelId);
            saveConfigValue('neonCategory', config.neonCategory);
            log('NEON_MODEL_LEARNED', {
              id: m[0],
              title,
              category: nextCat,
            });
          }
        }
      }
    }
    if (config.lockedModelId && config.lockedCategory === null) {
      const lockedInfo = state.models.get(config.lockedModelId);
      if (
        lockedInfo &&
        (typeof lockedInfo.category === 'string' || typeof lockedInfo.category === 'number')
      ) {
        config.lockedCategory = lockedInfo.category;
        saveConfigValue('lockedCategory', config.lockedCategory);
      }
    }
    log('MODELS_LEARNED', Array.from(state.models.values()));
  }

  function buildStatusSnapshot(): Record<string, unknown> {
    return {
      enabled: config.guardEnabled,
      blockReason5: config.blockReason5,
      forceNeonOnSend: config.forceNeonOnSend,
      neonModelId: config.neonModelId,
      neonCategory: config.neonCategory,
      lockedModelId: config.lockedModelId,
      lockedCategory: config.lockedCategory,
      lockedTitle: config.lockedModelId
        ? state.models.get(config.lockedModelId)?.title || null
        : null,
      lastObservedTurn: state.lastObservedTurn,
      savedMismatchCount: loadMismatchSnapshots().length,
      detectedProps: { ...state.props },
      hookedSymbols: Object.fromEntries(state.hooked),
      logCount: state.logs.length,
    };
  }

  function inspectHNvQHb(raw: string): void {
    const data = extractBatch(raw, 'hNvQHb');
    const obs = extractLatestTurnModel(data);
    if (!obs) return;

    state.lastObservedTurn = obs;
    if (!state.observedResponseIds.has(obs.responseId)) {
      state.observedResponseIds.add(obs.responseId);
      log('TURN_MODEL_OBSERVED', obs);
    }

    const expectedModelId = config.forceNeonOnSend
      ? config.neonModelId
      : config.guardEnabled
        ? config.lockedModelId
        : null;
    if (!expectedModelId) return;

    const expectedCategory = config.forceNeonOnSend
      ? config.neonCategory
      : config.lockedCategory;
    const expectedTitle =
      state.models.get(expectedModelId)?.title ||
      (config.forceNeonOnSend ? 'NEON' : expectedModelId);

    const isMismatch =
      (obs.actualModelId !== null && obs.actualModelId !== expectedModelId) ||
      (obs.actualModelId === null &&
        config.forceNeonOnSend &&
        !NEON_NAME_RE.test(obs.actualModelTitle || obs.actualModelSlug || ''));

    if (!isMismatch) return;

    // 仅针对本页发送后的最新回复触发异常提示与自动快照，避免刷新/打开历史会话误报
    const sendEpochSec = Math.floor(state.lastSendTs / 1000);
    const isRecentTurn =
      state.lastSendTs > 0 &&
      Date.now() - state.lastSendTs <= 180_000 &&
      (obs.turnEpochSec === null || obs.turnEpochSec >= sendEpochSec - 10);

    if (!isRecentTurn || state.alertedResponseIds.has(obs.responseId)) {
      return;
    }

    state.alertedResponseIds.add(obs.responseId);
    const expected = {
      modelId: expectedModelId,
      category: expectedCategory,
      title: expectedTitle,
      forceNeonOnSend: config.forceNeonOnSend,
      guardEnabled: config.guardEnabled,
    };

    log('TURN_MODEL_MISMATCH', { turn: obs, expected }, true);

    const snapshot: ForensicSnapshot = {
      ts: new Date().toISOString(),
      trigger: 'TURN_MODEL_MISMATCH',
      pageUrl: location.href,
      turn: obs,
      expected,
      status: buildStatusSnapshot(),
      recentRpcs: [...state.recentRpcs],
      recentLogs: state.logs.slice(-120),
    };

    const allSaved = saveMismatchSnapshot(snapshot);
    showMismatchToast(snapshot, allSaved.length, () => {
      downloadJsonFile(snapshot, 'gemini-model-mismatch');
    });
  }

  function sanitizeVxUbXb(raw: string, modify = config.guardEnabled): string {
    const data = extractBatch(raw, 'VxUbXb');
    const hasSignal =
      Array.isArray(data) &&
      ((Array.isArray(data[0]) && data[0].length > 0) ||
        (Array.isArray(data[5]) && data[5].length > 0) ||
        (Array.isArray(data[9]) && data[9].length > 0));
    if (!hasSignal) return raw;
    log('VXUBXB_SIGNAL_INTERCEPTED', { raw: data, blocked: modify });
    if (!modify) return raw;

    const match = VXUBXB_ENTRY_RE.exec(raw);
    if (!match) return raw;

    const delta = VXUBXB_CLEAN_ENTRY.length - match[0].length;
    const matchStart = match.index;
    const lineStart = raw.lastIndexOf('\n', matchStart) + 1;
    let patched =
      raw.slice(0, matchStart) +
      VXUBXB_CLEAN_ENTRY +
      raw.slice(matchStart + match[0].length);

    // 同步修正 batchexecute rt=c 分块长度行，防止长度不匹配导致前端解析中断
    if (delta !== 0 && lineStart >= 2) {
      const prevLineEnd = lineStart - 1;
      const prevLineStart = raw.lastIndexOf('\n', prevLineEnd - 1) + 1;
      const prevLine = raw.slice(prevLineStart, prevLineEnd);
      if (/^\d+$/.test(prevLine)) {
        const oldLen = Number(prevLine);
        const newLen = oldLen + delta;
        if (newLen > 0) {
          patched =
            patched.slice(0, prevLineStart) +
            String(newLen) +
            patched.slice(prevLineEnd);
        }
      }
    }

    return patched;
  }

  function isKnownModelId(val: unknown): val is string {
    return (
      typeof val === 'string' &&
      val.length > 0 &&
      (state.models.has(val) || MODEL_ID_HEX_RE.test(val))
    );
  }

  function guardHeader(val: string, url: string): string {
    const forceSendNeon = config.forceNeonOnSend && isStreamGenerateUrl(url);
    const targetModelId = forceSendNeon
      ? config.neonModelId
      : config.guardEnabled
        ? config.lockedModelId
        : null;
    const targetCategory = forceSendNeon
      ? config.neonCategory
      : config.guardEnabled
        ? config.lockedCategory
        : null;

    if (!targetModelId) return val;

    try {
      const arr = JSON.parse(val) as unknown[];
      if (!Array.isArray(arr)) return val;

      let changed = false;
      const fromModel = arr[4];
      const fromCat = arr[14];

      if (isKnownModelId(arr[4]) && arr[4] !== targetModelId) {
        arr[4] = targetModelId;
        changed = true;
      }

      if (
        targetCategory !== null &&
        arr[14] !== undefined &&
        arr[14] !== null &&
        (forceSendNeon || arr[14] !== 0) &&
        typeof arr[14] === typeof targetCategory &&
        arr[14] !== targetCategory
      ) {
        arr[14] = targetCategory;
        changed = true;
      }

      if (changed) {
        log(
          forceSendNeon ? 'SEND_STREAM_HEADER_REWRITTEN' : 'HEADER_REWRITTEN',
          {
            url,
            fromModel,
            toModel: arr[4],
            fromCat,
            toCat: arr[14],
          },
          true
        );
        return JSON.stringify(arr);
      }
    } catch {
      // ignore invalid JSON header
    }
    return val;
  }

  function extractModelFromJspbHeader(val: string): string | null {
    try {
      const arr = JSON.parse(val) as unknown[];
      return Array.isArray(arr) && typeof arr[4] === 'string' ? arr[4] : null;
    } catch {
      return null;
    }
  }

  function guardBinHeader(val: string, url: string): string {
    if (!config.forceNeonOnSend) return val;
    if (!isProcessSessionUrl(url) && !isStreamGenerateUrl(url)) return val;

    const patched = patchClientInfoBin(val, config.neonModelId, config.neonCategory);
    if (patched && patched.changed) {
      log(
        'SEND_BIN_HEADER_REWRITTEN',
        {
          url,
          fromModel: patched.fromModel,
          toModel: config.neonModelId,
          fromCat: patched.fromCategory,
          toCat: config.neonCategory,
        },
        true
      );
      return patched.value;
    }
    return val;
  }

  function guardProcessSessionUrl(urlStr: string): { url: string; changed: boolean } {
    if (!config.forceNeonOnSend || !isProcessSessionUrl(urlStr)) {
      return { url: urlStr, changed: false };
    }
    const res = rewriteProcessSessionUrlHeaders(
      urlStr,
      config.neonModelId,
      config.neonCategory
    );
    if (res.changed) {
      log(
        'SEND_SESSION_URL_REWRITTEN',
        {
          fromModel: res.fromModel,
          toModel: config.neonModelId,
          fromCat: res.fromCategory,
          toCat: config.neonCategory,
        },
        true
      );
    }
    return { url: res.url, changed: res.changed };
  }

  function guardProcessSessionBody(
    body: Document | XMLHttpRequestBodyInit | BodyInit | null | undefined,
    url: string
  ): { body: typeof body; changed: boolean } {
    if (!config.forceNeonOnSend || !isProcessSessionUrl(url)) {
      return { body, changed: false };
    }

    let rawStr: string | null = null;
    if (typeof body === 'string') {
      rawStr = body;
    } else if (body instanceof URLSearchParams) {
      rawStr = body.toString();
    }
    if (rawStr === null) return { body, changed: false };

    const res = rewriteProcessSessionBody(rawStr, config.neonModelId, config.neonCategory);
    if (res.changed) {
      log(
        'SEND_SESSION_BODY_REWRITTEN',
        {
          fromModel: res.fromModel,
          toModel: config.neonModelId,
          fromCat: res.fromCategory,
          toCat: config.neonCategory,
        },
        true
      );
      return { body: res.body, changed: true };
    }
    return { body, changed: false };
  }

  // Hook XHR
  const xhrProto = pageWin.XMLHttpRequest.prototype;
  const origOpen = xhrProto.open;
  const origSetHeader = xhrProto.setRequestHeader;
  const origSend = xhrProto.send;
  const origResponseTextDesc = Object.getOwnPropertyDescriptor(xhrProto, 'responseText');
  const origResponseDesc = Object.getOwnPropertyDescriptor(xhrProto, 'response');

  const sanitizedXhrCache = new WeakMap<XMLHttpRequest, string>();
  const pendingReads = new WeakMap<XMLHttpRequest, EventListener>();

  function releaseRead(xhr: XMLHttpRequest): void {
    const listener = pendingReads.get(xhr);
    if (listener) {
      xhr.removeEventListener('readystatechange', listener);
      pendingReads.delete(xhr);
    }
  }

  function getSanitizedXhrText(xhr: ExtendedXhr, nativeText: string): string {
    const cached = sanitizedXhrCache.get(xhr);
    if (cached !== undefined) return cached;
    const patched = sanitizeVxUbXb(nativeText);
    sanitizedXhrCache.set(xhr, patched);
    return patched;
  }

  if (origResponseTextDesc?.get && origResponseTextDesc.configurable) {
    const origGetText = origResponseTextDesc.get;
    Object.defineProperty(xhrProto, 'responseText', {
      configurable: true,
      enumerable: origResponseTextDesc.enumerable ?? true,
      get(this: ExtendedXhr) {
        const text = origGetText.call(this);
        if (!this.__gb_isVxUbXb || this.readyState !== 4 || typeof text !== 'string' || !text) {
          return text;
        }
        return getSanitizedXhrText(this, text);
      },
    });
  }

  if (origResponseDesc?.get && origResponseDesc.configurable) {
    const origGetResp = origResponseDesc.get;
    Object.defineProperty(xhrProto, 'response', {
      configurable: true,
      enumerable: origResponseDesc.enumerable ?? true,
      get(this: ExtendedXhr) {
        const resp = origGetResp.call(this);
        if (
          !this.__gb_isVxUbXb ||
          this.readyState !== 4 ||
          (this.responseType !== '' && this.responseType !== 'text') ||
          typeof resp !== 'string' ||
          !resp
        ) {
          return resp;
        }
        return getSanitizedXhrText(this, resp);
      },
    });
  }

  xhrProto.open = function (
    this: ExtendedXhr,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    let urlStr = String(url || '');
    const rewritten = guardProcessSessionUrl(urlStr);
    if (rewritten.changed) {
      urlStr = rewritten.url;
      url = url instanceof URL ? new URL(rewritten.url) : rewritten.url;
    }

    this.__gb_url = urlStr;
    this.__gb_method = String(method || 'GET');
    this.__gb_modelHint = null;
    this.__gb_isVxUbXb = false;
    sanitizedXhrCache.delete(this);
    const result = (origOpen as Function).call(this, method, url, ...rest);
    releaseRead(this);
    return result;
  };

  xhrProto.setRequestHeader = function (this: ExtendedXhr, k: string, v: string) {
    const lower = String(k).toLowerCase();
    if (lower === 'x-goog-ext-525001261-jspb') {
      v = guardHeader(v, this.__gb_url || '');
      this.__gb_modelHint = extractModelFromJspbHeader(v);
    } else if (lower === 'x-goog-ext-525001261-bin') {
      v = guardBinHeader(v, this.__gb_url || '');
    }
    return origSetHeader.call(this, k, v);
  };

  xhrProto.send = function (
    this: ExtendedXhr,
    body?: Document | XMLHttpRequestBodyInit | null
  ) {
    const url = this.__gb_url || '';
    const method = this.__gb_method || 'POST';

    if (isProcessSessionUrl(url) || isStreamGenerateUrl(url)) {
      state.lastSendTs = Date.now();
    }

    const sessionRes = guardProcessSessionBody(body, url);
    if (sessionRes.changed) {
      body = sessionRes.body as XMLHttpRequestBodyInit;
    }

    recordRpc('xhr', method, url, this.__gb_modelHint);

    if (
      config.guardEnabled &&
      config.lockedModelId &&
      isRpcUrl(url, 'L5adhe') &&
      typeof body === 'string'
    ) {
      const dec = decodeURIComponent(body);
      for (const id of state.models.keys()) {
        if (id !== config.lockedModelId && dec.includes(id)) {
          log('L5ADHE_PREF_REWRITTEN', { from: id, to: config.lockedModelId }, true);
          body = body.replaceAll(id, config.lockedModelId);
        }
      }
    }

    const isOtAQ7b = isRpcUrl(url, 'otAQ7b');
    const isVxUbXb = isRpcUrl(url, 'VxUbXb');
    const isHNvQHb = isRpcUrl(url, 'hNvQHb');
    this.__gb_isVxUbXb = isVxUbXb;

    if (isOtAQ7b || isHNvQHb) {
      const listener = () => {
        if (this.readyState !== 4) return;
        releaseRead(this);
        try {
          const text = this.responseText;
          if (!text) return;
          if (isOtAQ7b) learnOtAQ7b(text);
          if (isHNvQHb) inspectHNvQHb(text);
        } catch {
          // ignore binary/non-text XHR responses
        }
      };
      releaseRead(this);
      pendingReads.set(this, listener);
      this.addEventListener('readystatechange', listener);
    }

    return origSend.call(this, body);
  };

  // Hook fetch（非目标请求零分配直接透传）
  const origFetch = pageWin.fetch;
  if (typeof origFetch === 'function') {
    const TARGET_JSPB_HEADER = 'x-goog-ext-525001261-jspb';
    const TARGET_BIN_HEADER = 'x-goog-ext-525001261-bin';

    const hasTargetHeader = (hdrs: HeadersInit): boolean => {
      if (hdrs instanceof Headers) {
        return hdrs.has(TARGET_JSPB_HEADER) || hdrs.has(TARGET_BIN_HEADER);
      }
      if (Array.isArray(hdrs)) {
        for (let i = 0; i < hdrs.length; i++) {
          const k = hdrs[i][0].toLowerCase();
          if (k === TARGET_JSPB_HEADER || k === TARGET_BIN_HEADER) return true;
        }
        return false;
      }
      for (const k in hdrs) {
        const lower = k.toLowerCase();
        if (lower === TARGET_JSPB_HEADER || lower === TARGET_BIN_HEADER) return true;
      }
      return false;
    };

    const rewriteHeadersObj = (
      h: Headers,
      url: string
    ): { modified: boolean; modelHint: string | null } => {
      let modified = false;
      let modelHint: string | null = null;
      const jspbVal = h.get(TARGET_JSPB_HEADER);
      if (jspbVal !== null) {
        const nextJspb = guardHeader(jspbVal, url);
        modelHint = extractModelFromJspbHeader(nextJspb);
        if (nextJspb !== jspbVal) {
          h.set(TARGET_JSPB_HEADER, nextJspb);
          modified = true;
        }
      }
      const binVal = h.get(TARGET_BIN_HEADER);
      if (binVal !== null) {
        const nextBin = guardBinHeader(binVal, url);
        if (nextBin !== binVal) {
          h.set(TARGET_BIN_HEADER, nextBin);
          modified = true;
        }
      }
      return { modified, modelHint };
    };

    pageWin.fetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      let url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input?.url || '';
      const method =
        init?.method || (input instanceof Request ? input.method : 'GET');

      if (isProcessSessionUrl(url) || isStreamGenerateUrl(url)) {
        state.lastSendTs = Date.now();
      }

      const urlRewritten = guardProcessSessionUrl(url);
      if (urlRewritten.changed) {
        url = urlRewritten.url;
        if (typeof input === 'string') {
          input = url;
        } else if (input instanceof URL) {
          input = new URL(url);
        } else if (input instanceof Request) {
          input = new Request(url, input);
        }
      }

      if (init?.body !== undefined) {
        const bodyRes = guardProcessSessionBody(init.body, url);
        if (bodyRes.changed) {
          init = { ...init, body: bodyRes.body as BodyInit };
        }
      }

      let modelHint: string | null = null;
      const shouldCheckHeaders =
        (config.guardEnabled && Boolean(config.lockedModelId)) ||
        (config.forceNeonOnSend && (isProcessSessionUrl(url) || isStreamGenerateUrl(url)));

      if (shouldCheckHeaders) {
        const hdrs = init?.headers;
        if (hdrs) {
          if (hasTargetHeader(hdrs)) {
            const h = new Headers(hdrs);
            const res = rewriteHeadersObj(h, url);
            modelHint = res.modelHint;
            if (res.modified) {
              init = { ...init, headers: h };
            }
          }
        } else if (
          input instanceof Request &&
          (input.headers.has(TARGET_JSPB_HEADER) || input.headers.has(TARGET_BIN_HEADER))
        ) {
          const h = new Headers(input.headers);
          const res = rewriteHeadersObj(h, url);
          modelHint = res.modelHint;
          if (res.modified) {
            init = { ...init, headers: h };
          }
        }
      }

      recordRpc('fetch', method, url, modelHint);

      const isOtAQ7b = isRpcUrl(url, 'otAQ7b');
      const isVxUbXb = isRpcUrl(url, 'VxUbXb');
      const isHNvQHb = isRpcUrl(url, 'hNvQHb');
      const promise = origFetch.call(this, input, init);
      if (!isOtAQ7b && !isVxUbXb && !isHNvQHb) return promise;

      return promise.then(async (resp) => {
        const text = await resp.clone().text();
        if (isOtAQ7b) {
          learnOtAQ7b(text);
        }
        if (isHNvQHb) {
          inspectHNvQHb(text);
        }
        if (isVxUbXb) {
          const patched = sanitizeVxUbXb(text);
          if (patched !== text) {
            return new Response(patched, {
              status: resp.status,
              statusText: resp.statusText,
              headers: resp.headers,
            });
          }
        }
        return resp;
      });
    };
  }

  // 暴露调试控制句柄
  pageWin.__GEMINI_BLOCKER__ = {
    status: () => buildStatusSnapshot(),
    toggle: () => {
      config.guardEnabled = !config.guardEnabled;
      saveConfigValue('guardEnabled', config.guardEnabled);
      log('TOGGLED', { enabled: config.guardEnabled });
    },
    setBlockReason5: (v: boolean) => {
      config.blockReason5 = !!v;
      saveConfigValue('blockReason5', config.blockReason5);
      log('SET_BLOCK_REASON_5', { blockReason5: config.blockReason5 });
    },
    setForceNeonOnSend: (v: boolean) => {
      config.forceNeonOnSend = !!v;
      saveConfigValue('forceNeonOnSend', config.forceNeonOnSend);
      log('SET_FORCE_NEON_ON_SEND', { forceNeonOnSend: config.forceNeonOnSend });
    },
    exportLogs: () => {
      const status = buildStatusSnapshot();
      const payload = {
        status,
        recentRpcs: state.recentRpcs,
        mismatchSnapshots: loadMismatchSnapshots(),
        logs: state.logs,
      };
      const out = downloadJsonFile(payload, 'gemini-blocker-logs');
      console.log('[GeminiBlocker] 完整日志已触发 .json 下载（并尝试复制到剪贴板），摘要如下：', {
        status,
        tail: state.logs.slice(-20),
      });
      return out;
    },
    exportSnapshots: () => {
      const snapshots = loadMismatchSnapshots();
      const payload = {
        exportedAt: new Date().toISOString(),
        count: snapshots.length,
        snapshots,
      };
      const out = downloadJsonFile(payload, 'gemini-mismatch-snapshots');
      console.log(
        `[GeminiBlocker] 已导出 ${snapshots.length} 条模型异常诊断快照（触发 .json 下载并尝试复制）。`
      );
      return out;
    },
    clearSnapshots: () => {
      clearMismatchSnapshots();
      log('MISMATCH_SNAPSHOTS_CLEARED', {});
    },
  };
}
