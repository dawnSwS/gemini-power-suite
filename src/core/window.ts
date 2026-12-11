import { unsafeWindow } from 'vite-plugin-monkey/dist/client';
import type { GeminiWindow } from '../env';

export const pageWin: GeminiWindow = (
  typeof unsafeWindow !== 'undefined' ? unsafeWindow : window
) as unknown as GeminiWindow;

export function isTopFrame(): boolean {
  try {
    return window.top === window.self;
  } catch {
    return false;
  }
}
