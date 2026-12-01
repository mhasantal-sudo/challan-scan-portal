export const GITHUB_EXTRACT_WORKFLOW_YAML = `name: Extract Uploaded ZIP

on:
  push:
    paths:
      - '*.zip'
  workflow_dispatch:

permissions:
  contents: write

jobs:
  extract-zip:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Extract ZIP and commit files
        run: |
          ZIP_FILE=$(ls -1 *.zip 2>/dev/null | head -n 1 || true)
          if [ -z "$ZIP_FILE" ]; then
            echo "কোনো .zip ফাইল পাওয়া যায়নি!"
            exit 0
          fi
          unzip -o "$ZIP_FILE" -x ".github/workflows/*" -d .
          rm -f "$ZIP_FILE"
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"
          git add -A
          git reset HEAD -- .github/workflows/ 2>/dev/null || true
          if ! git diff --cached --quiet; then
            git commit -m "Extract $ZIP_FILE into repository"
            git push
          fi`;

function sanitizeWorkflowAppUrl(rawUrl?: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

export function buildGithubApkWorkflowYaml(defaultAppUrl?: string): string {
  const safeDefaultUrl = sanitizeWorkflowAppUrl(defaultAppUrl);
  const apiUrlExpr = safeDefaultUrl
    ? `\${{ github.event.inputs.app_url || vars.APP_URL || '${safeDefaultUrl}' }}`
    : `\${{ github.event.inputs.app_url || vars.APP_URL || '' }}`;

  return `name: Build Android APK

on:
  workflow_dispatch:
    inputs:
      app_url:
        description: 'Backend Server URL (ঐচ্ছিক)'
        required: false
        default: '${safeDefaultUrl}'

jobs:
  build-apk:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Setup Java 21
        uses: actions/setup-java@v4
        with:
          distribution: 'temurin'
          java-version: '21'

      - name: Install & Build Web Assets
        env:
          VITE_API_BASE_URL: ${apiUrlExpr}
        run: |
          npm install --legacy-peer-deps
          npm run build

      - name: Setup Capacitor Android & Build APK
        env:
          CI: 'true'
        run: |
          npm install --legacy-peer-deps @capacitor/core@^7.6.0 @capacitor/cli@^7.6.0 @capacitor/android@^7.6.0 @capacitor/filesystem@^7.1.0 @capacitor/share@^7.0.4
          if [ ! -f capacitor.config.ts ] && [ ! -f capacitor.config.json ]; then
            node <<'CAP_CFG_EOF'
          const fs = require('fs');
          fs.writeFileSync(
            'capacitor.config.json',
            JSON.stringify({ appId: 'com.foodoffice.challanscan', appName: 'Challan Scan', webDir: 'dist' }, null, 2)
          );
          CAP_CFG_EOF
          fi
          if [ ! -d android ]; then
            npx cap add android
          fi
          npx cap sync android
          node <<'MANIFEST_EOF'
          const fs = require('fs');
          const manifestPath = 'android/app/src/main/AndroidManifest.xml';
          if (fs.existsSync(manifestPath)) {
            let xml = fs.readFileSync(manifestPath, 'utf8');
            if (!xml.includes('android.permission.CAMERA')) {
              const perms = [
                '<uses-permission android:name="android.permission.CAMERA" />',
                '    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />',
                '',
                '    <application'
              ].join('\\n');
              xml = xml.replace('<application', perms);
              fs.writeFileSync(manifestPath, xml, 'utf8');
            }
          }
          MANIFEST_EOF
          MAIN_ACT="android/app/src/main/java/com/foodoffice/challanscan/MainActivity.java"
          mkdir -p "$(dirname "$MAIN_ACT")"
          cat <<'EOF' > "$MAIN_ACT"
          package com.foodoffice.challanscan;

          import android.app.DownloadManager;
          import android.content.ContentResolver;
          import android.content.ContentValues;
          import android.content.Context;
          import android.content.Intent;
          import android.net.Uri;
          import android.os.Build;
          import android.os.Bundle;
          import android.os.Environment;
          import android.print.PrintAttributes;
          import android.print.PrintDocumentAdapter;
          import android.print.PrintManager;
          import android.provider.MediaStore;
          import android.util.Base64;
          import android.webkit.CookieManager;
          import android.webkit.JavascriptInterface;
          import android.webkit.URLUtil;
          import android.webkit.WebView;
          import android.widget.Toast;
          import androidx.core.content.FileProvider;
          import com.getcapacitor.BridgeActivity;
          import java.io.File;
          import java.io.FileOutputStream;
          import java.io.OutputStream;

          public class MainActivity extends BridgeActivity {

              private void attachNativeBridge() {
                  if (getBridge() != null && getBridge().getWebView() != null) {
                      WebView webView = getBridge().getWebView();
                      webView.addJavascriptInterface(new AndroidNativeBridge(), "AndroidNative");
                      webView.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
                          try {
                              if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                                  DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
                                  String cleanMime = (mimetype != null ? mimetype.split(";")[0].trim() : "");
                                  if (!cleanMime.isEmpty()) request.setMimeType(cleanMime);
                                  String cookies = CookieManager.getInstance().getCookie(url);
                                  if (cookies != null) request.addRequestHeader("Cookie", cookies);
                                  request.addRequestHeader("User-Agent", userAgent);
                                  String fileName = URLUtil.guessFileName(url, contentDisposition, cleanMime);
                                  request.setTitle(fileName);
                                  request.setDescription("ডাউনলোড হচ্ছে...");
                                  request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                                  request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
                                  DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                                  if (dm != null) {
                                      dm.enqueue(request);
                                      Toast.makeText(MainActivity.this, "Downloads ফোল্ডারে ডাউনলোড শুরু হয়েছে: " + fileName, Toast.LENGTH_LONG).show();
                                  }
                              }
                          } catch (Exception e) {
                              Toast.makeText(MainActivity.this, "Download error: " + e.getMessage(), Toast.LENGTH_LONG).show();
                          }
                      });
                  }
              }

              @Override
              public void onCreate(Bundle savedInstanceState) {
                  super.onCreate(savedInstanceState);
                  attachNativeBridge();
              }

              @Override
              public void onStart() {
                  super.onStart();
                  attachNativeBridge();
              }

              private class AndroidNativeBridge {

                  @JavascriptInterface
                  public void printWebView(final String jobName) {
                      MainActivity.this.runOnUiThread(() -> {
                          try {
                              WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                              if (webView == null) return;
                              PrintManager printManager = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                              if (printManager == null) return;
                              String safeJob = (jobName != null && !jobName.trim().isEmpty())
                                  ? jobName.trim()
                                  : "Challan_Report";
                              PrintDocumentAdapter printAdapter = webView.createPrintDocumentAdapter(safeJob);
                              PrintAttributes.Builder builder = new PrintAttributes.Builder();
                              builder.setMediaSize(PrintAttributes.MediaSize.ISO_A4);
                              printManager.print(safeJob, printAdapter, builder.build());
                          } catch (Exception e) {
                              Toast.makeText(MainActivity.this, "Print failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
                          }
                      });
                  }

                  @JavascriptInterface
                  public String saveToDownloads(String base64Data, String fileName, String mimeType) {
                      try {
                          String cleanBase64 = base64Data != null ? base64Data : "";
                          int commaIdx = cleanBase64.indexOf(',');
                          if (cleanBase64.startsWith("data:") && commaIdx > 0) {
                              cleanBase64 = cleanBase64.substring(commaIdx + 1);
                          }
                          byte[] bytes = Base64.decode(cleanBase64, Base64.DEFAULT);
                          String safeName = (fileName != null && !fileName.trim().isEmpty())
                              ? fileName.trim().replaceAll("[/:*?<>|]+", "_")
                              : "challan_export";
                          String rawMime = (mimeType != null && !mimeType.trim().isEmpty())
                              ? mimeType.trim()
                              : "application/octet-stream";
                          int semiIdx = rawMime.indexOf(';');
                          String resolvedMime = (semiIdx > 0 ? rawMime.substring(0, semiIdx) : rawMime).trim();
                          if (resolvedMime.isEmpty()) resolvedMime = "application/octet-stream";

                          Uri savedUri = null;
                          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                              ContentValues values = new ContentValues();
                              values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                              values.put(MediaStore.Downloads.MIME_TYPE, resolvedMime);
                              values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                              values.put(MediaStore.Downloads.IS_PENDING, 1);

                              ContentResolver resolver = getContentResolver();
                              savedUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                              if (savedUri != null) {
                                  try (OutputStream os = resolver.openOutputStream(savedUri)) {
                                      if (os != null) {
                                          os.write(bytes);
                                          os.flush();
                                      }
                                  }
                                  values.clear();
                                  values.put(MediaStore.Downloads.IS_PENDING, 0);
                                  resolver.update(savedUri, values, null, null);
                              }
                          } else {
                              File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                              if (dir == null || (!dir.exists() && !dir.mkdirs())) {
                                  dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                              }
                              if (dir == null) {
                                  dir = getCacheDir();
                              }
                              if (!dir.exists()) {
                                  dir.mkdirs();
                              }
                              File outFile = new File(dir, safeName);
                              try (FileOutputStream fos = new FileOutputStream(outFile)) {
                                  fos.write(bytes);
                                  fos.flush();
                              }
                              try {
                                  savedUri = FileProvider.getUriForFile(
                                      MainActivity.this,
                                      getPackageName() + ".fileprovider",
                                      outFile
                                  );
                              } catch (Exception fpErr) {
                                  File appDir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                                  if (appDir == null) appDir = getCacheDir();
                                  if (appDir != null) {
                                      if (!appDir.exists()) appDir.mkdirs();
                                      File shareCopy = new File(appDir, safeName);
                                      try (FileOutputStream fos2 = new FileOutputStream(shareCopy)) {
                                          fos2.write(bytes);
                                          fos2.flush();
                                      }
                                      savedUri = FileProvider.getUriForFile(
                                          MainActivity.this,
                                          getPackageName() + ".fileprovider",
                                          shareCopy
                                      );
                                  }
                              }
                          }

                          if (savedUri == null) {
                              return "ERROR:Could not create file";
                          }

                          final Uri finalUri = savedUri;
                          final String finalMime = resolvedMime;
                          MainActivity.this.runOnUiThread(() -> {
                              Toast.makeText(
                                  MainActivity.this,
                                  "Downloads ফোল্ডারে সেভ হয়েছে: " + safeName,
                                  Toast.LENGTH_LONG
                              ).show();
                              try {
                                  Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                                  viewIntent.setDataAndType(finalUri, finalMime);
                                  viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                  startActivity(Intent.createChooser(viewIntent, safeName));
                              } catch (Exception ignored) {
                                  try {
                                      Intent shareIntent = new Intent(Intent.ACTION_SEND);
                                      shareIntent.setType(finalMime);
                                      shareIntent.putExtra(Intent.EXTRA_STREAM, finalUri);
                                      shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                                      startActivity(Intent.createChooser(shareIntent, safeName));
                                  } catch (Exception ignored2) {}
                              }
                          });
                          return savedUri.toString();
                      } catch (Exception e) {
                          return "ERROR:" + e.getMessage();
                      }
                  }
              }
          }
          EOF
          cd android
          chmod +x gradlew
          ./gradlew assembleDebug --no-daemon

      - name: Upload APK Artifact
        uses: actions/upload-artifact@v4
        with:
          name: Challan-Scan-Android-APK
          path: android/app/build/outputs/apk/debug/app-debug.apk`;
}
