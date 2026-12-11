import { pageWin } from './window';
import { createLogger } from './logger';

export type NamespaceObj = Record<string, unknown>;
export type ExportListener = (
  value: unknown,
  exportName: string,
  ns: NamespaceObj
) => void;
export type NamespaceScanListener = (ns: NamespaceObj) => void;

const logger = createLogger('BardNS');
const exportListeners: ExportListener[] = [];
const scanListeners: NamespaceScanListener[] = [];

let installed = false;
let nsRef: NamespaceObj | undefined;
let rawNsTarget: NamespaceObj | undefined;

function notifyAllExports(ns: NamespaceObj): void {
  for (const listener of scanListeners) {
    try {
      listener(ns);
    } catch (err) {
      __DEBUG__ && logger.warn('命名空间扫描监听器异常:', err);
    }
  }
  for (const key of Object.keys(ns)) {
    const val = ns[key];
    for (const listener of exportListeners) {
      try {
        listener(val, key, ns);
      } catch (err) {
        __DEBUG__ && logger.warn(`导出监听异常 (${key}):`, err);
      }
    }
  }
}

function wrapNamespace(targetObj: NamespaceObj): NamespaceObj {
  if (!targetObj || typeof targetObj !== 'object') return targetObj;
  if ((targetObj as { __geminiPowerSuiteProxied?: boolean }).__geminiPowerSuiteProxied) {
    return targetObj;
  }

  rawNsTarget = targetObj;
  notifyAllExports(targetObj);

  const proxy = new Proxy(targetObj, {
    set(target, prop, value, receiver) {
      const ok = Reflect.set(target, prop, value, receiver);
      if (typeof prop === 'string') {
        // Closure 会先赋值类/函数本身，再在同一同步块挂载静态属性，因此微任务延后通知
        queueMicrotask(() => {
          const currentVal = target[prop];
          for (const listener of exportListeners) {
            try {
              listener(currentVal, prop, target);
            } catch (err) {
              __DEBUG__ && logger.warn(`Proxy 导出监听异常 (${prop}):`, err);
            }
          }
          for (const listener of scanListeners) {
            try {
              listener(target);
            } catch (err) {
              __DEBUG__ && logger.warn('Proxy 命名空间监听器异常:', err);
            }
          }
        });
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
    const timer = setInterval(() => {
      if (pageWin.default_BardChatUi) {
        rawNsTarget = pageWin.default_BardChatUi;
        notifyAllExports(pageWin.default_BardChatUi);
      }
    }, 500);
    setTimeout(() => clearInterval(timer), 60000);
  }
}

export function onNamespaceExport(listener: ExportListener): void {
  exportListeners.push(listener);
  ensureBardNamespaceHook();
  if (rawNsTarget) {
    for (const key of Object.keys(rawNsTarget)) {
      try {
        listener(rawNsTarget[key], key, rawNsTarget);
      } catch (err) {
        __DEBUG__ && logger.warn(`初始导出监听异常 (${key}):`, err);
      }
    }
  }
}

export function onNamespaceScan(listener: NamespaceScanListener): void {
  scanListeners.push(listener);
  ensureBardNamespaceHook();
  if (rawNsTarget) {
    try {
      listener(rawNsTarget);
    } catch (err) {
      __DEBUG__ && logger.warn('初始命名空间监听异常:', err);
    }
  }
}

export function getBardNamespace(): NamespaceObj | undefined {
  return rawNsTarget || pageWin.default_BardChatUi;
}
