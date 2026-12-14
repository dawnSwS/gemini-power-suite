import { GM_getValue, GM_setValue } from 'vite-plugin-monkey/dist/client';

export interface TurnModelObservation {
  conversationId: string;
  responseId: string;
  requestedModelId: string | null;
  actualModelId: string | null;
  actualModelTitle: string | null;
  actualCategory: number | null;
  actualModelSlug: string | null;
  turnEpochSec: number | null;
}

export interface RpcTraceEntry {
  ts: string;
  transport: 'xhr' | 'fetch';
  method: string;
  endpoint: string;
  rpcids: string | null;
  modelHint?: string | null;
}

export interface ForensicSnapshot {
  ts: string;
  trigger: 'TURN_MODEL_MISMATCH';
  pageUrl: string;
  turn: TurnModelObservation;
  expected: {
    modelId: string | null;
    category: string | number | null;
    title: string | null;
    forceNeonOnSend: boolean;
    guardEnabled: boolean;
  };
  status: Record<string, unknown>;
  recentRpcs: RpcTraceEntry[];
  recentLogs: unknown[];
}

const SNAPSHOTS_STORAGE_KEY = 'model_mismatch_snapshots';
const MAX_STORED_SNAPSHOTS = 10;
const TOAST_ID = 'gps-model-mismatch-toast';

export function loadMismatchSnapshots(): ForensicSnapshot[] {
  const raw = GM_getValue<ForensicSnapshot[]>(SNAPSHOTS_STORAGE_KEY, []);
  return Array.isArray(raw) ? raw : [];
}

export function saveMismatchSnapshot(snapshot: ForensicSnapshot): ForensicSnapshot[] {
  const list = loadMismatchSnapshots();
  list.push(snapshot);
  while (list.length > MAX_STORED_SNAPSHOTS) {
    list.shift();
  }
  GM_setValue(SNAPSHOTS_STORAGE_KEY, list);
  return list;
}

export function clearMismatchSnapshots(): void {
  GM_setValue(SNAPSHOTS_STORAGE_KEY, []);
}

export function downloadJsonFile(payload: unknown, filenamePrefix: string): string {
  const out = JSON.stringify(payload, null, 2);
  try {
    const blob = new Blob([out], { type: 'application/json;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    a.href = blobUrl;
    a.download = `${filenamePrefix}-${ts}.json`;
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  } catch {
    // ignore download error in restricted environments
  }
  try {
    navigator.clipboard?.writeText(out).catch(() => {});
  } catch {
    // ignore clipboard error
  }
  return out;
}

/**
 * 从 hNvQHb 响应数据中提取最新一轮对话实际使用的模型元数据。
 * 结构参考真实抓包：
 *   turn[0] = [conversationId, responseId]
 *   turn[2][4] = requestedModelId
 *   turn[3][14] = modeId, turn[3][17] = actualModelId,
 *   turn[3][21] = actualModelTitle, turn[3][24] = actualCategory, turn[3][31] = actualModelSlug
 *   turn[4][0] = epochSeconds
 */
export function extractLatestTurnModel(data: unknown): TurnModelObservation | null {
  if (!Array.isArray(data) || !Array.isArray(data[0]) || data[0].length === 0) {
    return null;
  }

  const turns = data[0] as unknown[];
  let latestTurn: unknown[] | null = null;
  let latestTs = -1;

  for (const item of turns) {
    if (!Array.isArray(item) || !Array.isArray(item[0])) continue;
    const ts =
      Array.isArray(item[4]) && typeof item[4][0] === 'number' ? item[4][0] : 0;
    if (!latestTurn || ts > latestTs) {
      latestTurn = item;
      latestTs = ts;
    }
  }

  if (!latestTurn) return null;

  const ids = latestTurn[0] as unknown[];
  const conversationId = typeof ids[0] === 'string' ? ids[0] : '';
  const responseId = typeof ids[1] === 'string' ? ids[1] : '';
  if (!responseId) return null;

  const promptMeta = Array.isArray(latestTurn[2]) ? latestTurn[2] : [];
  const respMeta = Array.isArray(latestTurn[3]) ? latestTurn[3] : [];

  const requestedModelId =
    typeof promptMeta[4] === 'string' && promptMeta[4].length > 0 ? promptMeta[4] : null;
  const modeId14 =
    typeof respMeta[14] === 'string' && respMeta[14].length > 0 ? respMeta[14] : null;
  const modeId17 =
    typeof respMeta[17] === 'string' && respMeta[17].length > 0 ? respMeta[17] : null;
  const actualModelId = modeId17 || modeId14;
  const actualModelTitle =
    typeof respMeta[21] === 'string' && respMeta[21].length > 0 ? respMeta[21] : null;
  const actualCategory = typeof respMeta[24] === 'number' ? respMeta[24] : null;
  const actualModelSlug =
    typeof respMeta[31] === 'string' && respMeta[31].length > 0 ? respMeta[31] : null;
  const turnEpochSec =
    Array.isArray(latestTurn[4]) && typeof latestTurn[4][0] === 'number'
      ? latestTurn[4][0]
      : null;

  if (!actualModelId && !actualModelTitle && !actualModelSlug) {
    return null;
  }

  return {
    conversationId,
    responseId,
    requestedModelId,
    actualModelId,
    actualModelTitle,
    actualCategory,
    actualModelSlug,
    turnEpochSec,
  };
}

let toastTimer: number | null = null;

export function showMismatchToast(
  snapshot: ForensicSnapshot,
  totalSaved: number,
  onDownload: () => void
): void {
  try {
    const parent = document.body || document.documentElement;
    if (!parent) return;

    const existing = document.getElementById(TOAST_ID);
    if (existing) existing.remove();
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }

    const actualLabel =
      snapshot.turn.actualModelTitle ||
      snapshot.turn.actualModelSlug ||
      snapshot.turn.actualModelId ||
      '未知模型';
    const expectedLabel =
      snapshot.expected.title || snapshot.expected.modelId || 'NEON';

    const box = document.createElement('div');
    box.id = TOAST_ID;
    box.style.cssText = [
      'position:fixed',
      'right:20px',
      'bottom:20px',
      'z-index:2147483646',
      'max-width:360px',
      'padding:12px 14px',
      'border-radius:12px',
      'background:rgba(28,28,32,0.95)',
      'color:#f3f4f6',
      'border:1px solid rgba(245,158,11,0.55)',
      'box-shadow:0 10px 28px rgba(0,0,0,0.42)',
      'font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif',
      'backdrop-filter:blur(8px)',
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;gap:10px;font-weight:600;color:#fbbf24;margin-bottom:6px;';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = '⚠️ 检测到本轮实际模型与预期不符';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.style.cssText =
      'background:transparent;border:none;color:#9ca3af;font-size:16px;line-height:1;cursor:pointer;padding:0 2px;';
    closeBtn.onclick = () => box.remove();

    header.append(titleSpan, closeBtn);

    const detail = document.createElement('div');
    detail.style.cssText = 'color:#e5e7eb;margin-bottom:8px;word-break:break-word;';
    detail.textContent = `实际：${actualLabel}（预期：${expectedLabel}）。已自动保存诊断日志快照（本地共 ${totalSaved} 条）。`;

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;';

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.textContent = '下载诊断日志';
    dlBtn.style.cssText =
      'background:#f59e0b;color:#111827;border:none;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:600;cursor:pointer;';
    dlBtn.onclick = () => {
      onDownload();
      box.remove();
    };

    actions.append(dlBtn);
    box.append(header, detail, actions);
    parent.appendChild(box);

    toastTimer = window.setTimeout(() => {
      box.remove();
      toastTimer = null;
    }, 12000);
  } catch {
    // ignore DOM errors
  }
}
