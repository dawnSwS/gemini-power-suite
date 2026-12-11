export interface Logger {
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

const noop = () => {};

export function createLogger(tag: string, debug = true): Logger {
  const prefix = `[GeminiSuite][${tag}]`;
  return {
    log: __DEBUG__ && debug ? (...args: unknown[]) => console.log(prefix, ...args) : noop,
    info: __DEBUG__ ? (...args: unknown[]) => console.info(prefix, ...args) : noop,
    warn: __DEBUG__ ? (...args: unknown[]) => console.warn(prefix, ...args) : noop,
    error: (...args: unknown[]) => console.error(prefix, ...args),
  };
}
