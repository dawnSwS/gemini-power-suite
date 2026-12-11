import { createLogger } from '../../core/logger';
import { getBardNamespace } from '../../core/bard-namespace';
import {
  getComponentDef,
  getInputPropName,
  getOutputPropName,
  getLViewFromElement,
  readSignalOrValue,
  type IvyComponentDef,
} from '../../core/angular-ivy';
import {
  detectFileType,
  uploadFileToGemini,
  type UploadedGeminiFile,
} from './scotty-upload';

const logger = createLogger('ForceEdit');

export const SVG_NS = 'http://www.w3.org/2000/svg';
export const EDIT_ICON_PATH =
  'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zm17.71-10.21a1.003 1.003 0 0 0 0-1.42l-2.34-2.34a1.003 1.003 0 0 0-1.42 0l-1.83 1.83 3.75 3.75 1.84-1.82z';
export const ATTACH_ICON_PATH =
  'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5a2.5 2.5 0 0 1 5 0v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5a2.5 2.5 0 0 0 5 0V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z';

export function createSvgIcon(pathD: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', pathD);
  svg.appendChild(path);
  return svg;
}

interface ConversationStore {
  dispatch: (action: Record<string, unknown>) => unknown;
  select: (...args: unknown[]) => unknown;
}

interface ConversationService {
  store: ConversationStore;
}

interface UserQueryContext {
  cmp: Record<string, unknown>;
  def: IvyComponentDef;
  textProp: string;
  filesProp: string;
  turnProp: string;
  updateOutProp: string;
  convService: ConversationService | null;
}

interface TurnData {
  request?: Record<string, unknown>;
  response?: { turnId?: string };
}

interface EditorFileEntry {
  id: string;
  status: 'ready' | 'uploading' | 'error';
  data: UploadedGeminiFile;
  error: string;
}

function findConversationService(cmp: Record<string, unknown>): ConversationService | null {
  for (const val of Object.values(cmp)) {
    if (
      val &&
      typeof val === 'object' &&
      'store' in val &&
      (val as ConversationService).store &&
      typeof (val as ConversationService).store.dispatch === 'function' &&
      typeof (val as ConversationService).store.select === 'function'
    ) {
      return val as ConversationService;
    }
  }
  return null;
}

function matchUserQueryComponent(item: unknown): UserQueryContext | null {
  if (!item || typeof item !== 'object') return null;
  const def = getComponentDef(item);
  if (!def) return null;

  const textProp = getInputPropName(def, 'textQuery');
  const filesProp = getInputPropName(def, 'uploadedFiles');
  const turnProp = getInputPropName(def, 'turn');
  const updateOutProp = getOutputPropName(def, 'updateQueryEvent');

  if (textProp && filesProp && turnProp && updateOutProp) {
    const cmp = item as Record<string, unknown>;
    return {
      cmp,
      def,
      textProp,
      filesProp,
      turnProp,
      updateOutProp,
      convService: findConversationService(cmp),
    };
  }
  return null;
}

function findUserQueryContext(uqcEl: Element): UserQueryContext | null {
  const candidateEls = [uqcEl.querySelector('.user-query-container'), uqcEl].filter(
    (el): el is Element => Boolean(el)
  );
  const queue: unknown[][] = [];
  const visited = new Set<unknown[]>();

  for (const el of candidateEls) {
    const lv = getLViewFromElement(el);
    if (lv && !visited.has(lv)) {
      queue.push(lv);
    }
  }

  if (queue.length === 0) {
    __DEBUG__ && logger.warn('未能从 DOM 读取到 LView', {
      uqcCtx: uqcEl.__ngContext__,
      hasDefaultNs: !!getBardNamespace(),
    });
    return null;
  }

  let fallbackMatch: UserQueryContext | null = null;

  while (queue.length > 0) {
    const lv = queue.shift();
    if (!Array.isArray(lv) || visited.has(lv)) continue;
    visited.add(lv);

    if (lv.length > 8) {
      const ctxMatch = matchUserQueryComponent(lv[8]);
      if (ctxMatch) {
        if (ctxMatch.convService) return ctxMatch;
        if (!fallbackMatch) fallbackMatch = ctxMatch;
      }
    }

    for (let i = 0; i < lv.length; i++) {
      if (i === 8) continue;
      const item = lv[i];
      if (!item || typeof item !== 'object') continue;

      if (Array.isArray(item)) {
        if (item.length > 10 && !visited.has(item)) queue.push(item);
        continue;
      }

      const m = matchUserQueryComponent(item);
      if (m) {
        if (m.convService) return m;
        if (!fallbackMatch) fallbackMatch = m;
      }
    }
  }

  if (!fallbackMatch) {
    __DEBUG__ && logger.warn('遍历 LView 后未匹配到 user-query-content 组件实例', {
      visitedCount: visited.size,
    });
  }
  return fallbackMatch;
}

function detectRequestFilesKey(turn: TurnData | undefined, fallbackKey: string): string {
  const req = turn?.request;
  if (!req || typeof req !== 'object') return fallbackKey;
  if (Array.isArray(req[fallbackKey])) return fallbackKey;
  for (const [k, v] of Object.entries(req)) {
    if (
      Array.isArray(v) &&
      v.length > 0 &&
      v[0] &&
      typeof v[0] === 'object' &&
      ('filename' in v[0] || 'blobId' in v[0] || 'fileType' in v[0])
    ) {
      return k;
    }
  }
  return fallbackKey;
}

function resendTurnWithPatch(
  ctx: UserQueryContext,
  newText: string,
  newFiles: UploadedGeminiFile[]
): void {
  const { cmp, turnProp, filesProp, updateOutProp, convService } = ctx;
  const turn = readSignalOrValue<TurnData>(cmp, turnProp);
  const turnId = turn?.response?.turnId;

  if (!turn || !turnId) {
    throw new Error('无法获取当前对话轮次的 turnId，请确保该轮对话已完成生成。');
  }

  const reqFilesKey = detectRequestFilesKey(turn, filesProp);
  const emitter = cmp[updateOutProp] as { emit?: (value: string) => void } | undefined;
  if (!emitter || typeof emitter.emit !== 'function') {
    throw new Error('无法找到 updateQueryEvent 事件发射器。');
  }

  const store = convService?.store;
  if (store && typeof store.dispatch === 'function') {
    const origDispatch = store.dispatch;
    let patched = false;

    const restore = () => {
      if (store.dispatch !== origDispatch) {
        store.dispatch = origDispatch;
      }
    };

    store.dispatch = function (action: Record<string, unknown>) {
      if (
        !patched &&
        action &&
        action.type === '[Conversations] Resend Request' &&
        action.turnId === turnId &&
        action.patch &&
        typeof action.patch === 'object'
      ) {
        patched = true;
        const patchedAction = {
          ...action,
          patch: {
            ...(action.patch as Record<string, unknown>),
            textQuery: newText,
            [reqFilesKey]: newFiles,
          },
        };
        restore();
        return origDispatch.call(this, patchedAction);
      }
      return origDispatch.call(this, action);
    };

    setTimeout(restore, 3000);
  }

  emitter.emit(newText);
}

export function openUnifiedEditor(uqcEl: Element): void {
  const existing = uqcEl.querySelector('.g-ep') as (HTMLElement & { __cleanup?: () => void }) | null;
  if (existing) {
    existing.__cleanup?.();
    existing.remove();
    return;
  }

  const ctx = findUserQueryContext(uqcEl);
  if (!ctx) {
    alert('未能定位该消息的 Angular 组件上下文，请刷新页面或等待消息加载完成。');
    return;
  }

  const currentText = readSignalOrValue<string>(ctx.cmp, ctx.textProp) || '';
  const turn = readSignalOrValue<TurnData>(ctx.cmp, ctx.turnProp);
  const reqFilesKey = detectRequestFilesKey(turn, ctx.filesProp);
  const rawFiles =
    turn?.request && Array.isArray(turn.request[reqFilesKey])
      ? (turn.request[reqFilesKey] as UploadedGeminiFile[])
      : readSignalOrValue<UploadedGeminiFile[]>(ctx.cmp, ctx.filesProp) || [];

  const fileItems: EditorFileEntry[] = rawFiles.map((f, idx) => ({
    id: `orig-${idx}-${Date.now()}`,
    status: 'ready',
    data: f,
    error: '',
  }));

  const panel = document.createElement('div');
  panel.className = 'g-ep';

  const header = document.createElement('div');
  header.className = 'g-eh';
  header.textContent = '修改提示与附件（支持拖放或粘贴图片/文件）';

  const filesListEl = document.createElement('div');
  filesListEl.className = 'g-fl';

  const textarea = document.createElement('textarea');
  textarea.className = 'g-ta';
  textarea.placeholder = '输入新的提示词（可选：若保留了至少 1 个附件，此处可留空）';
  textarea.value = currentText;

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.multiple = true;
  fileInput.style.display = 'none';

  const statusEl = document.createElement('div');
  statusEl.className = 'g-sm';

  const footer = document.createElement('div');
  footer.className = 'g-ef';

  const leftTools = document.createElement('div');
  leftTools.className = 'g-lt';

  const addFileBtn = document.createElement('button');
  addFileBtn.type = 'button';
  addFileBtn.className = 'g-b g-bs';
  const addFileLabel = document.createElement('span');
  addFileLabel.textContent = '添加/替换文件';
  addFileBtn.append(createSvgIcon(ATTACH_ICON_PATH), addFileLabel);
  addFileBtn.addEventListener('click', () => fileInput.click());

  const clearFilesBtn = document.createElement('button');
  clearFilesBtn.type = 'button';
  clearFilesBtn.className = 'g-b g-bs';
  clearFilesBtn.textContent = '清空附件';
  const revokeBlobUrl = (item: EditorFileEntry) => {
    const u = item.data.previewUrl;
    if (u && u.startsWith('blob:')) URL.revokeObjectURL(u);
  };
  const cleanupAllBlobs = () => {
    for (const item of fileItems) revokeBlobUrl(item);
  };
  (panel as HTMLElement & { __cleanup?: () => void }).__cleanup = cleanupAllBlobs;

  clearFilesBtn.addEventListener('click', () => {
    cleanupAllBlobs();
    fileItems.length = 0;
    renderFiles();
    updateSubmitState();
  });

  leftTools.append(addFileBtn, clearFilesBtn);

  const rightTools = document.createElement('div');
  rightTools.className = 'g-rt';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'g-b g-bs';
  cancelBtn.textContent = '取消';
  cancelBtn.addEventListener('click', () => { cleanupAllBlobs(); panel.remove(); });

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'g-b g-bp';
  submitBtn.textContent = '更新并重新生成';

  rightTools.append(cancelBtn, submitBtn);
  footer.append(leftTools, rightTools);
  panel.append(header, filesListEl, textarea, footer, statusEl, fileInput);

  function updateSubmitState(): void {
    const hasUploading = fileItems.some((item) => item.status === 'uploading');
    const readyCount = fileItems.filter((item) => item.status === 'ready').length;
    const hasText = textarea.value.trim().length > 0;
    submitBtn.disabled = hasUploading || (!hasText && readyCount === 0);
    clearFilesBtn.style.display = fileItems.length > 0 ? 'inline-flex' : 'none';
  }

  function renderFiles(): void {
    filesListEl.replaceChildren();
    if (fileItems.length === 0) {
      filesListEl.style.display = 'none';
      return;
    }
    filesListEl.style.display = 'flex';

    for (const item of fileItems) {
      const chip = document.createElement('div');
      chip.className = 'g-fc';

      const f = item.data;
      const thumbUrl = f.thumbnailUrl || f.previewUrl || (f.fileType === 1 ? f.url : '');
      if (thumbUrl) {
        const img = document.createElement('img');
        img.src = thumbUrl;
        img.alt = f.filename || 'image';
        chip.appendChild(img);
      } else {
        const extBadge = document.createElement('span');
        extBadge.className = 'g-fi';
        const ext = (f.filename || 'FILE').split('.').pop()?.slice(0, 4).toUpperCase() || 'FILE';
        extBadge.textContent = ext;
        chip.appendChild(extBadge);
      }

      const nameEl = document.createElement('span');
      nameEl.className = 'g-fn';
      nameEl.title = f.filename || '未命名文件';
      nameEl.textContent = f.filename || '未命名文件';
      chip.appendChild(nameEl);

      if (item.status === 'uploading') {
        const st = document.createElement('span');
        st.className = 'g-fs';
        st.textContent = '上传中…';
        chip.appendChild(st);
      } else if (item.status === 'error') {
        const st = document.createElement('span');
        st.className = 'g-fs';
        st.style.color = '#d93025';
        st.textContent = '失败';
        st.title = item.error;
        chip.appendChild(st);
      }

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'g-fr';
      removeBtn.title = '移除此附件';
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        revokeBlobUrl(item);
        const idx = fileItems.indexOf(item);
        if (idx >= 0) fileItems.splice(idx, 1);
        renderFiles();
        updateSubmitState();
      });
      chip.appendChild(removeBtn);

      filesListEl.appendChild(chip);
    }
  }

  async function handleNewFiles(fileList: FileList | null): Promise<void> {
    if (!fileList || fileList.length === 0) return;
    statusEl.textContent = '';

    for (const file of Array.from(fileList)) {
      const entry: EditorFileEntry = {
        id: `new-${Date.now()}-${Math.random()}`,
        status: 'uploading',
        data: {
          filename: file.name,
          mimeType: file.type,
          fileType: detectFileType(file.type, file.name),
          previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
        },
        error: '',
      };
      fileItems.push(entry);
      renderFiles();
      updateSubmitState();

      try {
        const uploaded = await uploadFileToGemini(file);
        entry.data = uploaded;
        entry.status = 'ready';
      } catch (err) {
        entry.status = 'error';
        entry.error = err instanceof Error ? err.message : String(err);
        statusEl.textContent = `文件 "${file.name}" 上传失败：${entry.error}`;
      }
      renderFiles();
      updateSubmitState();
    }
  }

  fileInput.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement;
    void handleNewFiles(target.files);
    target.value = '';
  });

  panel.addEventListener('dragover', (e) => {
    e.preventDefault();
    panel.classList.add('g-do');
  });
  panel.addEventListener('dragleave', () => panel.classList.remove('g-do'));
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    panel.classList.remove('g-do');
    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      void handleNewFiles(e.dataTransfer.files);
    }
  });

  textarea.addEventListener('paste', (e) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      void handleNewFiles(files);
    }
  });

  textarea.addEventListener('input', updateSubmitState);
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      panel.remove();
    } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !submitBtn.disabled) {
      submitBtn.click();
    }
  });

  submitBtn.addEventListener('click', () => {
    statusEl.textContent = '';
    const readyFiles = fileItems.filter((i) => i.status === 'ready').map((i) => i.data);
    const newText = textarea.value;
    try {
      resendTurnWithPatch(ctx, newText, readyFiles);
      panel.remove();
    } catch (err) {
      statusEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  renderFiles();
  updateSubmitState();

  const container = uqcEl.querySelector('.user-query-container') || uqcEl;
  container.appendChild(panel);
  textarea.focus();
}
