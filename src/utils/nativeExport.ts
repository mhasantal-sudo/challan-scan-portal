import { isCapacitorRuntime } from './api.ts';

interface AndroidNativeBridge {
  printWebView?: (jobName: string) => void;
  saveToDownloads?: (
    base64Data: string,
    fileName: string,
    mimeType: string
  ) => string;
}

interface CapacitorPluginsShape {
  Filesystem?: {
    writeFile: (options: {
      path: string;
      data: string;
      directory?: string;
    }) => Promise<{ uri?: string }>;
  };
  Share?: {
    share: (options: {
      title?: string;
      text?: string;
      url?: string;
      dialogTitle?: string;
    }) => Promise<unknown>;
  };
}

function getAndroidNativeBridge(): AndroidNativeBridge | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AndroidNative?: AndroidNativeBridge };
  return w.AndroidNative || null;
}

function getCapacitorPlugins(): CapacitorPluginsShape | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    Capacitor?: { Plugins?: CapacitorPluginsShape };
  };
  return w.Capacitor?.Plugins || null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x4000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
        reader.readAsDataURL(blob);
      });
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx !== -1) {
        return dataUrl.slice(commaIdx + 1);
      }
    } catch {
      // Fallback to ArrayBuffer encoder
    }
  }
  return arrayBufferToBase64(await blob.arrayBuffer());
}

function isAndroidWebView(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /;\s*wv\)|WebView/i.test(ua) && /Android/i.test(ua);
}

function triggerDirectUrlDownload(url: string, filename: string): void {
  const safeUrl = String(url || '').trim();
  if (!safeUrl) return;
  const a = document.createElement('a');
  a.href = safeUrl;
  a.download = filename;
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function triggerBlobAnchorDownload(blob: Blob, safeFilename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeFilename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function tryNavigatorShareFile(
  blob: Blob,
  safeFilename: string,
  cleanMime: string
): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof File === 'undefined') {
    return false;
  }
  const nav = navigator as Navigator & {
    canShare?: (data?: ShareData) => boolean;
  };
  if (typeof nav.share !== 'function') return false;
  try {
    const file = new File([blob], safeFilename, { type: cleanMime });
    if (typeof nav.canShare === 'function' && !nav.canShare({ files: [file] })) {
      return false;
    }
    await nav.share({
      title: safeFilename,
      files: [file],
    });
    return true;
  } catch {
    return false;
  }
}

export type SaveFileResult =
  | 'web'
  | 'native-downloads'
  | 'capacitor-share'
  | 'direct-url';

export interface SaveBlobOptions {
  directDownloadUrl?: string;
}

export async function saveBlobFile(
  blob: Blob,
  filename: string,
  mimeType?: string,
  options?: SaveBlobOptions
): Promise<SaveFileResult> {
  const resolvedMime =
    mimeType || blob.type || 'application/octet-stream';
  const cleanMime =
    resolvedMime.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
  const safeFilename =
    filename.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'download';

  if (!isCapacitorRuntime()) {
    if (isAndroidWebView() && options?.directDownloadUrl) {
      triggerDirectUrlDownload(options.directDownloadUrl, safeFilename);
      return 'direct-url';
    }
    triggerBlobAnchorDownload(blob, safeFilename);
    return 'web';
  }

  const base64 = await blobToBase64(blob);

  // 1. Prefer native Android MediaStore Downloads + FileProvider opener
  const androidBridge = getAndroidNativeBridge();
  if (androidBridge && typeof androidBridge.saveToDownloads === 'function') {
    const savedResult = androidBridge.saveToDownloads(
      base64,
      safeFilename,
      cleanMime
    );
    if (savedResult && !savedResult.startsWith('ERROR:')) {
      return 'native-downloads';
    }
  }

  // 2. Fallback to Capacitor Filesystem + Share plugins
  const plugins = getCapacitorPlugins();
  if (plugins?.Filesystem?.writeFile) {
    let fileUri = '';
    for (const dir of ['DOCUMENTS', 'CACHE']) {
      try {
        const res = await plugins.Filesystem.writeFile({
          path: safeFilename,
          data: base64,
          directory: dir,
        });
        if (res?.uri) {
          fileUri = res.uri;
          break;
        }
      } catch {
        // Try next directory
      }
    }

    if (fileUri) {
      if (plugins.Share?.share) {
        try {
          await plugins.Share.share({
            title: safeFilename,
            text: safeFilename,
            url: fileUri,
            dialogTitle: safeFilename,
          });
        } catch {
          // User may dismiss share sheet after saving to Documents
        }
      }
      return 'capacitor-share';
    }
  }

  // 3. Fallback to Web Share API (if supported on Android WebView/Chrome)
  if (await tryNavigatorShareFile(blob, safeFilename, cleanMime)) {
    return 'capacitor-share';
  }

  // 4. Fallback to direct authenticated download ticket URL (triggers WebView DownloadListener)
  if (options?.directDownloadUrl) {
    triggerDirectUrlDownload(options.directDownloadUrl, safeFilename);
    return 'direct-url';
  }

  // 5. Final browser anchor fallback when running in https://localhost PWA without native bridge
  if (
    typeof window !== 'undefined' &&
    window.location.protocol !== 'capacitor:' &&
    window.location.protocol !== 'file:'
  ) {
    triggerBlobAnchorDownload(blob, safeFilename);
    return 'web';
  }

  throw new Error(
    'APK-তে ফাইল ডাউনলোড করতে সেটিংস থেকে নতুন আপডেটেড APK বিল্ড করে ইনস্টল করুন।'
  );
}

export async function triggerPrint(
  jobTitle = 'Challan_Report',
  onApkFallback?: () => Promise<void>
): Promise<void> {
  if (!isCapacitorRuntime()) {
    window.print();
    return;
  }

  const androidBridge = getAndroidNativeBridge();
  if (androidBridge && typeof androidBridge.printWebView === 'function') {
    androidBridge.printWebView(jobTitle);
    return;
  }

  if (onApkFallback) {
    await onApkFallback();
    return;
  }

  window.print();
}




