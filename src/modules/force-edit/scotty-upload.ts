import { pageWin } from '../../core/window';
import { getWizGlobalData } from '../../core/wiz-data';

export interface UploadedGeminiFile {
  filename: string;
  mimeType: string;
  fileType: number;
  fileSource?: number;
  blobId?: string;
  url?: string;
  previewUrl?: string;
  thumbnailUrl?: string;
}

export function detectFileType(mimeType: string, filename: string): number {
  const mime = (mimeType || '').toLowerCase();
  const ext = (filename || '').split('.').pop()?.toLowerCase() || '';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic'].includes(ext)) {
    return 1;
  }
  if (mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'mkv', 'avi'].includes(ext)) {
    return 2;
  }
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac'].includes(ext)) {
    return 4;
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return 9;
  }
  if (
    mime.startsWith('text/') ||
    ['txt', 'md', 'csv', 'json', 'js', 'ts', 'py', 'html', 'css', 'xml', 'yaml', 'yml'].includes(ext)
  ) {
    return 3;
  }
  if (['zip', 'tar', 'gz'].includes(ext)) {
    return 15;
  }
  return 0;
}

export async function uploadFileToGemini(file: File): Promise<UploadedGeminiFile> {
  const wiz = getWizGlobalData();
  const uploadUrl =
    (typeof wiz.h1eoVe === 'string' && wiz.h1eoVe) || 'https://push.clients6.google.com/upload/';
  const pushId = typeof wiz.qKIAYe === 'string' ? wiz.qKIAYe : '';
  const clientPctx = typeof wiz.Ylro7b === 'string' ? wiz.Ylro7b : '';

  if (!pushId) {
    throw new Error('未能从 WIZ_global_data 读取到 Push-ID，请刷新页面后重试。');
  }

  const startHeaders: Record<string, string> = {
    'Push-ID': pushId,
    'X-Tenant-Id': 'bard-storage',
    'X-Goog-Upload-Protocol': 'resumable',
    'X-Goog-Upload-Command': 'start',
    'X-Goog-Upload-Header-Content-Length': String(file.size),
    'X-Goog-Upload-Header-Content-Type': file.type || 'application/octet-stream',
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
  };
  if (clientPctx) startHeaders['X-Client-Pctx'] = clientPctx;

  const startResp = await pageWin.fetch(uploadUrl, {
    method: 'POST',
    headers: startHeaders,
    body: `File name: ${file.name}`,
    credentials: 'include',
  });

  if (!startResp.ok) {
    throw new Error(`初始化上传失败 (HTTP ${startResp.status})`);
  }

  const sessionUrl = startResp.headers.get('x-goog-upload-url');
  if (!sessionUrl) {
    throw new Error('未收到上传会话地址 (x-goog-upload-url)');
  }

  const uploadHeaders: Record<string, string> = {
    'Push-ID': pushId,
    'X-Tenant-Id': 'bard-storage',
    'X-Goog-Upload-Command': 'upload, finalize',
    'X-Goog-Upload-Offset': '0',
  };
  if (clientPctx) uploadHeaders['X-Client-Pctx'] = clientPctx;

  const uploadResp = await pageWin.fetch(sessionUrl, {
    method: 'POST',
    headers: uploadHeaders,
    body: file,
    credentials: 'include',
  });

  if (!uploadResp.ok) {
    throw new Error(`上传文件内容失败 (HTTP ${uploadResp.status})`);
  }

  const blobId = (await uploadResp.text()).trim();
  if (!blobId) {
    throw new Error('服务器返回的 blobId 为空');
  }

  const mimeType = file.type || 'application/octet-stream';
  const fileType = detectFileType(mimeType, file.name);
  const localPreviewUrl = fileType === 1 ? URL.createObjectURL(file) : undefined;

  return {
    filename: file.name,
    mimeType,
    fileType,
    fileSource: 1,
    blobId,
    ...(localPreviewUrl
      ? { url: localPreviewUrl, previewUrl: localPreviewUrl, thumbnailUrl: localPreviewUrl }
      : {}),
  };
}
