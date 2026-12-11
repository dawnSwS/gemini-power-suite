import { pageWin } from './window';
import { createLogger } from './logger';

export type NamespaceObj = Record<string, unknown>;
export type ExportListener = (
  value: unknown,
  exportName: string,
  ns: NamespaceObj
) => void;

const logger = createLogger('BardNS');
const exportListeners = new Set<{ listener: ExportListener }>();

let installed = false;
let nsRef: NamespaceObj | undefined;
let rawNsTarget: NamespaceObj | undefined;

function notifyKey(ns: NamespaceObj, key: string): void {
  const val = ns[key];
  for (const { listener } of exportListeners) {
    try {
      listener(val, key, ns);
    } catch (err) {
      __DEBUG__ && logger.warn(`导出监听异常 (${key}):`, err);
    }
  }
}

function notifyAllExports(ns: NamespaceObj): void {
  for (const key of Object.keys(ns)) {
    notifyKey(ns, key);
  }
}

function wrapNamespace(targetObj: NamespaceObj): NamespaceObj {
  if (!targetObj || typeof targetObj !== 'object') return targetObj;
  if ((targetObj as { __geminiPowerSuiteProxied?: boolean }).__geminiPowerSuiteProxied) {
    return targetObj;
  }

  rawNsTarget = targetObj;
  notifyAllExports(targetObj);

  // 将同一同步批次内的多次属性赋值合并到单次微任务，避免上千次独立 microtask 调度
  const pendingKeys = new Set<string>();
  let flushScheduled = false;

  const flushPending = () => {
    flushScheduled = false;
    if (pendingKeys.size === 0) return;
    const keys = Array.from(pendingKeys);
    pendingKeys.clear();
    for (const key of keys) {
      if (exportListeners.size === 0) break;
      notifyKey(targetObj, key);
    }
  };

  const proxy = new Proxy(targetObj, {
    set(target, prop, value, receiver) {
      const ok = Reflect.set(target, prop, value, receiver);
      if (typeof prop === 'string' && exportListeners.size > 0) {
        pendingKeys.add(prop);
        if (!flushScheduled) {
          flushScheduled = true;
          queueMicrotask(flushPending);
        }
      }
      return ok;
    },
  });

  Object.defineProperty(targetObj, '__geminiPowerSuiteProxied', {
    value: true,
    enumerable: false,
  });

  return proxy;
}

export function ensureBardNamespaceHook(): void {
  if (installed) return;
  installed = true;

  if (pageWin.default_BardChatUi) {
    nsRef = wrapNamespace(pageWin.default_BardChatUi);
  }

  try {
    Object.defineProperty(pageWin, 'default_BardChatUi', {
      configurable: true,
      enumerable: true,
      get() {
        return nsRef;
      },
      set(v: NamespaceObj) {
        nsRef = wrapNamespace(v);
      },
    });
    __DEBUG__ && logger.log('已安装 window.default_BardChatUi 统一命名空间拦截器');
  } catch (err) {
    __DEBUG__ && logger.warn('defineProperty 劫持 default_BardChatUi 失败，降级为定时扫描:', err);
    const seenKeys = new Set<string>();
    const timer = setInterval(() => {
      if (exportListeners.size === 0) { clearInterval(timer); return; }
      const ns = pageWin.default_BardChatUi;
      if (!ns) return;
      rawNsTarget = ns;
      for (const key of Object.keys(ns)) {
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          notifyKey(ns, key);
        }
      }
    }, 500);
    setTimeout(() => clearInterval(timer), 60000);
  }
}

export function onNamespaceExport(listener: ExportListener): () => void {
  const subscription = { listener };
  exportListeners.add(subscription);
  ensureBardNamespaceHook();
  let active = true;
  const unsubscribe = () => {
    if (!active) return;
    active = false;
    exportListeners.delete(subscription);
  };
  if (rawNsTarget) {
    for (const key of Object.keys(rawNsTarget)) {
      if (!active) break;
      try {
        listener(rawNsTarget[key], key, rawNsTarget);
      } catch (err) {
        __DEBUG__ && logger.warn(`初始导出监听异常 (${key}):`, err);
      }
    }
  }
  return unsubscribe;
}

export function getBardNamespace(): NamespaceObj | undefined {
  return rawNsTarget || pageWin.default_BardChatUi;
}
