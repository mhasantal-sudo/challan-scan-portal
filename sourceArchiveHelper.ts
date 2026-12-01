import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'data',
  '.git',
  '.aistudio',
]);

const EXPORTABLE_EXT_RE =
  /\.(ts|tsx|css|html|json|md|js|mjs|cjs|svg|png|jpg|jpeg|webp|ttf|woff|woff2|rules)$/i;

const BINARY_EXT_RE =
  /\.(png|jpe?g|webp|ttf|woff2?|ico|zip|gz)$/i;

const ROOT_SOURCE_FILES = [
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'index.html',
  'metadata.json',
  'server.ts',
  'sourceArchiveHelper.ts',
  'firebase-applet-config.json',
  'firebase-blueprint.json',
  'firestore.rules',
  'eslint.config.js',
  'capacitor.config.ts',
  'capacitor.config.json',
  '.env.example',
  '.gitignore',
];

export function collectExportableSourceFiles(rootDir: string): string[] {
  const collectFiles = (dir: string, relBase = ''): string[] => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (relPath.startsWith('public/assets/aistudio')) {
        continue;
      }
      if (entry.isDirectory()) {
        out.push(...collectFiles(fullPath, relPath));
      } else if (
        EXPORTABLE_EXT_RE.test(entry.name) &&
        !entry.name.includes('package-lock') &&
        !entry.name.includes('challan-store') &&
        !entry.name.includes('source-snapshot') &&
        !entry.name.endsWith('.zip')
      ) {
        out.push(relPath);
      }
    }
    return out;
  };

  const rootFiles = ROOT_SOURCE_FILES.filter((f) =>
    fs.existsSync(path.join(rootDir, f))
  );
  const srcFiles = collectFiles(path.join(rootDir, 'src'), 'src').sort();
  const publicFiles = collectFiles(
    path.join(rootDir, 'public'),
    'public'
  ).sort();
  return Array.from(new Set([...rootFiles, ...srcFiles, ...publicFiles]));
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function createZipArchive(
  entries: Array<{ name: string; data: Buffer }>
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed);
    const crc = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

export function buildSourceZipBuffer(rootDir: string): Buffer {
  const allFiles = collectExportableSourceFiles(rootDir);
  const entries = allFiles.map((relPath) => ({
    name: relPath,
    data: fs.readFileSync(path.join(rootDir, relPath)),
  }));
  return createZipArchive(entries);
}

export function buildSourceBundleText(rootDir: string): string {
  const allFiles = collectExportableSourceFiles(rootDir).filter(
    (relPath) => !BINARY_EXT_RE.test(relPath)
  );

  const parts: string[] = [
    '================================================================================',
    'CHALLAN QR SCANNER & REGISTER PORTAL — FULL SOURCE CODE BUNDLE',
    `Generated: ${new Date().toISOString()}`,
    '================================================================================',
    '',
    '--- GITHUB & ANDROID APK QUICK STEPS ---',
    '1. GitHub Repository Setup:',
    '   Create each file below at its exact relative path, then run:',
    '   git init && git add . && git commit -m "Initial commit"',
    '   git branch -M main && git remote add origin <YOUR_GITHUB_REPO_URL>',
    '   git push -u origin main',
    '',
    '2. Run Web Server Locally:',
    '   npm install && npm run dev',
    '',
    '3. Build Android APK (via Capacitor):',
    '   npm run build',
    '   npm install @capacitor/core @capacitor/cli @capacitor/android',
    '   npx cap init "Challan Scan" "com.foodoffice.challanscan" --web-dir=dist',
    '   npx cap add android && npx cap sync android',
    '   (Or build APK on GitHub Actions using gradle assembleDebug in android/)',
    '================================================================================',
    '',
  ];

  for (const relPath of allFiles) {
    const absPath = path.join(rootDir, relPath);
    const content = fs.readFileSync(absPath, 'utf8');
    parts.push(`\n// ==================== FILE: ${relPath} ====================`);
    parts.push(content);
    parts.push(`// ==================== END: ${relPath} ====================\n`);
  }

  return parts.join('\n');
}

export type GithubPushMode =
  | 'direct-source'
  | 'web-source-only'
  | 'zip-and-workflow'
  | 'source-and-zip';

export async function collectGitHubPushEntries(
  rootDir: string,
  options: { pushMode?: GithubPushMode; appUrl?: string } = {}
): Promise<Array<{ path: string; data: Buffer }>> {
  const mode: GithubPushMode = options.pushMode || 'direct-source';
  const { GITHUB_EXTRACT_WORKFLOW_YAML, buildGithubApkWorkflowYaml } =
    await import('./src/utils/githubWorkflows.ts');
  const apkYaml = buildGithubApkWorkflowYaml(options.appUrl);

  const entries: Array<{ path: string; data: Buffer }> = [];

  if (mode === 'zip-and-workflow') {
    entries.push(
      {
        path: 'Challan_Portal_GitHub_Source.zip',
        data: buildSourceZipBuffer(rootDir),
      },
      {
        path: '.github/workflows/extract-zip.yml',
        data: Buffer.from(GITHUB_EXTRACT_WORKFLOW_YAML, 'utf8'),
      },
      {
        path: '.github/workflows/build-apk.yml',
        data: Buffer.from(apkYaml, 'utf8'),
      }
    );
    return entries;
  }

  const allFiles = collectExportableSourceFiles(rootDir);
  for (const relPath of allFiles) {
    entries.push({
      path: relPath.replace(/\\/g, '/'),
      data: fs.readFileSync(path.join(rootDir, relPath)),
    });
  }

  if (mode === 'web-source-only') {
    return entries;
  }

  if (mode === 'source-and-zip') {
    entries.push({
      path: 'Challan_Portal_GitHub_Source.zip',
      data: buildSourceZipBuffer(rootDir),
    });
  }

  entries.push({
    path: '.github/workflows/build-apk.yml',
    data: Buffer.from(apkYaml, 'utf8'),
  });

  return entries;
}
