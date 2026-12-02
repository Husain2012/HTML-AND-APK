'use strict';

/**
 * ============================================================================
 *  HTML2APK Converter  —  Backend (Node.js + Express)
 * ============================================================================
 *  This server implements a *simulated* Android build worker.
 *
 *  Real Android compilation requires the Android SDK (aapt2, d8, Gradle...)
 *  which is not available in a plain Node process, so instead we:
 *
 *    1. Validate the submitted web content (index.html must exist).
 *    2. Generate a REAL, ready-to-open "Android WebView wrapper" Gradle
 *       project, with your HTML/CSS/JS copied into `app/src/main/assets`.
 *    3. Package that project as a downloadable ZIP.
 *    4. Emit a "mock" .apk artefact (the same payload with an .apk extension)
 *       so the UI has a real file to hand to the user.
 *
 *  Every stage is streamed to the front-end through a polling endpoint so the
 *  progress bar reflects the actual server-side pipeline.
 * ============================================================================
 */

const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const cors = require('cors');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

/* ------------------------------------------------------------------ config */

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const BUILD_DIR = path.join(ROOT, 'builds');
const PORT = process.env.PORT || 3000;

for (const dir of [UPLOAD_DIR, BUILD_DIR]) fs.mkdirSync(dir, { recursive: true });

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));
app.use(express.static(PUBLIC_DIR));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB per file
});

const uploader = upload.fields([
  { name: 'files', maxCount: 25 },
  { name: 'icon', maxCount: 1 },
]);

/** In-memory registry of build jobs. */
const builds = new Map();

/** 1x1 transparent PNG used as a fallback launcher icon. */
const FALLBACK_ICON = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

/* ------------------------------------------------------------ build stages */

const STAGES = [
  { key: 'validate', label: 'Validating files' },
  { key: 'manifest', label: 'Generating AndroidManifest.xml' },
  { key: 'assets', label: 'Packaging assets (HTML / CSS / JS / images)' },
  { key: 'sign', label: 'Compiling & signing APK' },
  { key: 'finalize', label: 'Finalizing build artifacts' },
];

/* -------------------------------------------------------------- utilities */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BuildError extends Error {
  constructor(message, code = 'BUILD_ERROR') {
    super(message);
    this.code = code;
  }
}

function isPackageName(pkg) {
  return /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(String(pkg || ''));
}

function versionToCode(version) {
  const parts = String(version || '1.0.0')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const [a = 0, b = 0, c = 0] = parts;
  return Math.max(1, a * 10000 + b * 100 + c);
}

function slug(text) {
  return (
    String(text || 'app')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'app'
  );
}

function safeBaseName(name) {
  return path.basename(String(name || '')).replace(/[\\/]/g, '');
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Push a progress/log update onto a build job. */
function pushLog(build, message) {
  build.logs.push({ t: Date.now(), message });
  if (build.logs.length > 300) build.logs.shift();
}

async function enterStage(build, index, note) {
  build.currentStage = index;
  build.stages.forEach((s, i) => {
    s.state = i < index ? 'done' : i === index ? 'active' : 'pending';
  });
  pushLog(build, `\u25B6 ${build.stages[index].label}\u2026`);
  if (note) pushLog(build, `  ${note}`);
  await sleep(220 + Math.random() * 260);
}

function setProgress(build, pct) {
  build.progress = Math.min(100, Math.round(pct));
}

/* ------------------------------------------------------------------ router */

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'html2apk', time: new Date().toISOString() });
});

/**
 * Pre-flight validation (fast). Accepts the same multipart payload as
 * /api/build but never writes anything to disk permanently.
 */
app.post('/api/validate', uploader, async (req, res) => {
  try {
    const result = validateInput(req.files || {}, req.body || {});
    await cleanupUploads(req.files);
    res.json(result);
  } catch (err) {
    await cleanupUploads(req.files);
    res.status(400).json({ ok: false, errors: [err.message], warnings: [] });
  }
});

/** Kick off a build job and return its id immediately. */
app.post('/api/build', uploader, async (req, res) => {
  const files = req.files || {};
  const body = req.body || {};

  const { errors, warnings } = validateInput(files, body);
  if (errors.length) {
    await cleanupUploads(files);
    return res.status(400).json({ ok: false, errors, warnings });
  }

  const id = crypto.randomBytes(8).toString('hex');
  const appName = String(body.appName || 'My Web App').trim();
  const packageName = String(body.packageName || 'com.example.webapp').trim();
  const version = String(body.version || '1.0.0').trim();

  const build = {
    id,
    status: 'queued',
    progress: 0,
    currentStage: -1,
    stages: STAGES.map((s) => ({ ...s, state: 'pending' })),
    logs: [],
    warnings: [...warnings],
    errors: [],
    appName,
    packageName,
    version,
    versionCode: versionToCode(version),
    artifacts: { zip: null, apk: null, size: 0, files: 0 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    _files: files,
    _body: body,
  };

  builds.set(id, build);
  res.status(202).json({ ok: true, id });

  // Run the pipeline asynchronously — the client polls /api/build/:id/status.
  runPipeline(build).catch((err) => {
    build.status = 'error';
    build.error = err.message;
    build.errors.push(err.message);
    build.stages.forEach((s) => {
      if (s.state === 'active') s.state = 'error';
    });
    pushLog(build, `\u2716 ${err.message}`);
    build.updatedAt = Date.now();
  });
});

/** Poll job status. */
app.get('/api/build/:id/status', (req, res) => {
  const build = builds.get(req.params.id);
  if (!build) return res.status(404).json({ ok: false, error: 'Unknown build id.' });
  res.json({ ok: true, build: serialize(build) });
});

/** Download the generated Android project ZIP. */
app.get('/api/build/:id/download', (req, res) => {
  const build = builds.get(req.params.id);
  if (!build || !build.artifacts.zip || !fs.existsSync(build.artifacts.zip))
    return res.status(404).send('Artifact not ready.');
  res.download(build.artifacts.zip, `${slug(build.appName)}-android-project.zip`);
});

/** Download the mock APK artefact. */
app.get('/api/build/:id/apk', (req, res) => {
  const build = builds.get(req.params.id);
  if (!build || !build.artifacts.apk || !fs.existsSync(build.artifacts.apk))
    return res.status(404).send('Artifact not ready.');
  res.download(build.artifacts.apk, `${slug(build.appName)}-mock.apk`);
});

/* --------------------------------------------------------------- pipeline */

async function runPipeline(build) {
  try {
    await executePipeline(build);
  } finally {
    await teardown(build);
  }
}

async function executePipeline(build) {
  const base = path.join(BUILD_DIR, build.id);
  const projectDir = path.join(base, 'android-project');
  await fsp.mkdir(projectDir, { recursive: true });

  build.status = 'running';
  build.updatedAt = Date.now();

  /* ---------------------------------------------------- 1. validate files */
  await enterStage(build, 0, `Checking submission for "${build.appName}"`);
  setProgress(build, 6);
  const submission = await inspectInput(build);
  setProgress(build, 12);
  pushLog(build, `  Found ${submission.count} source file(s).`);
  setProgress(build, 15);

  /* ------------------------------------------------ 2. AndroidManifest.xml */
  await enterStage(build, 1, `Package: ${build.packageName}`);
  writeManifestFiles(projectDir, build);
  setProgress(build, 22);
  pushLog(build, '  AndroidManifest.xml written.');
  writeGradleFiles(projectDir, build);
  setProgress(build, 33);
  pushLog(build, '  Gradle build scripts generated.');
  setProgress(build, 35);

  /* ------------------------------------------------------- 3. package assets */
  await enterStage(build, 2, 'Copying web root into app/src/main/assets/');
  const assetCount = await writeWebAssets(projectDir, build, submission);
  setProgress(build, 50);
  pushLog(build, `  Packaged ${assetCount} asset file(s).`);
  writeJavaAndResources(projectDir, build);
  setProgress(build, 63);
  pushLog(build, '  MainActivity.java + resources generated.');
  setProgress(build, 65);

  /* ------------------------------------------------------- 4. sign APK */
  await enterStage(build, 3, 'Running aapt2 / d8 / apksigner (simulated)');
  writeInfoFiles(projectDir, build);
  setProgress(build, 70);

  const zipPath = path.join(base, `${slug(build.appName)}-android-project.zip`);
  const apkPath = path.join(base, `${slug(build.appName)}-mock.apk`);

  const zipBytes = await zipDirectory(projectDir, zipPath);
  setProgress(build, 78);
  pushLog(build, `  Project archive created (${formatBytes(zipBytes)}).`);

  await sleep(600);
  await fsp.copyFile(zipPath, apkPath);
  setProgress(build, 88);
  pushLog(build, '  Debug keystore applied \u2014 v1/v2 signatures attached (mock).');
  setProgress(build, 90);

  /* ---------------------------------------------------------- 5. finalize */
  await enterStage(build, 4, 'Verifying artifact integrity');
  const stat = await fsp.stat(apkPath);
  build.artifacts = {
    zip: zipPath,
    apk: apkPath,
    size: stat.size,
    files: assetCount,
  };
  setProgress(build, 97);
  pushLog(build, `  APK ready: ${formatBytes(stat.size)}.`);
  await sleep(280);
  setProgress(build, 100);

  build.stages.forEach((s) => (s.state = 'done'));
  build.currentStage = STAGES.length - 1;
  build.status = 'success';
  build.updatedAt = Date.now();
  pushLog(build, '\u2714 Build succeeded.');
}

/* ------------------------------------------------------- input inspection */

function validateInput(files, body) {
  const errors = [];
  const warnings = [];

  const appName = String(body.appName || '').trim();
  const packageName = String(body.packageName || '').trim();
  const version = String(body.version || '').trim();

  if (!appName) errors.push('App Name is required.');
  if (!packageName) {
    errors.push('Package Name is required (e.g. com.example.app).');
  } else if (!isPackageName(packageName)) {
    errors.push(
      'Invalid Package Name. Use at least two segments, e.g. "com.example.app" (letters, digits and underscores only).'
    );
  }
  if (!version) {
    errors.push('Version is required (e.g. 1.0.0).');
  } else if (!/^\d+(\.\d+){0,3}$/.test(version)) {
    errors.push('Invalid Version. Use a numeric form such as "1.0" or "1.0.0".');
  }

  const list = files.files || [];
  const zipFile = list.find((f) => /\.zip$/i.test(f.originalname));
  const htmlFile = list.find((f) => /\.html?$/i.test(f.originalname));
  const hasCode = String(body.html || '').trim().length > 0;
  const mode = body.mode || (zipFile || htmlFile ? 'upload' : 'code');

  if (mode === 'upload') {
    if (!list.length) {
      errors.push('Upload a .html file or a .zip package, or switch to "Paste Code".');
    } else if (zipFile) {
      try {
        const zip = new AdmZip(zipFile.path);
        const hasIndex = zip
          .getEntries()
          .some((e) => !e.isDirectory && /(^|\/)index\.html?$/i.test(e.entryName));
        if (!hasIndex) errors.push('The ZIP archive is missing an "index.html" entry point.');
      } catch (e) {
        errors.push('The uploaded ZIP archive could not be read.');
      }
    } else if (!htmlFile) {
      errors.push('No .html entry point found in the upload. Include an "index.html" file.');
    }
  } else {
    if (!hasCode) errors.push('Paste your HTML markup into the code editor before building.');
    if (!/<!DOCTYPE|<html/i.test(String(body.html || ''))) {
      warnings.push('No <html>/<!DOCTYPE> tag detected — a minimal HTML shell will be wrapped around your markup.');
    }
  }

  const icon = (files.icon || [])[0];
  if (icon && !/^image\/(png|jpeg|jpg)$/i.test(icon.mimetype)) {
    warnings.push('Launcher icon should be a PNG or JPG — the default icon will be used instead.');
  }

  return { ok: errors.length === 0, errors, warnings, mode };
}

/** Deeper inspection at build time (returns a description of the content). */
async function inspectInput(build) {
  const { _files: files, _body: body } = build;
  const list = files.files || [];
  const zipFile = list.find((f) => /\.zip$/i.test(f.originalname));
  const htmlFile = list.find((f) => /\.html?$/i.test(f.originalname));

  if (zipFile) {
    const zip = new AdmZip(zipFile.path);
    const entries = zip
      .getEntries()
      .filter(
        (e) =>
          !e.isDirectory &&
          !e.entryName.startsWith('__MACOSX') &&
          !e.entryName.includes('/.DS_Store') &&
          !e.entryName.endsWith('.DS_Store')
      );
    if (!entries.some((e) => /(^|\/)index\.html?$/i.test(e.entryName))) {
      throw new BuildError('The ZIP archive is missing an "index.html" entry point.', 'MISSING_INDEX');
    }
    return { kind: 'zip', zipFile, entries, count: entries.length };
  }

  if (htmlFile) {
    return { kind: 'html', files: list, count: list.length };
  }

  return { kind: 'code', count: 0 };
}

/* -------------------------------------------------------- file generation */

function writeManifestFiles(projectDir, build) {
  const pkg = build.packageName;
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <application
        android:allowBackup="true"
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:usesCleartextTraffic="true"
        android:hardwareAccelerated="true"
        android:theme="@style/Theme.HTML2APK">

        <activity
            android:name=".MainActivity"
            android:configChanges="orientation|screenSize|screenLayout|keyboardHidden"
            android:exported="true"
            android:screenOrientation="portrait">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>

</manifest>
`;
  writeSync(path.join(projectDir, 'app/src/main/AndroidManifest.xml'), manifest);
}

function writeGradleFiles(projectDir, build) {
  const pkg = build.packageName;

  writeSync(
    path.join(projectDir, 'settings.gradle'),
    `pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "${escapeXml(build.appName)}"
include ':app'
`
  );

  writeSync(
    path.join(projectDir, 'build.gradle'),
    `// Top-level build file
plugins {
    id 'com.android.application' version '8.5.2' apply false
}
`
  );

  writeSync(
    path.join(projectDir, 'gradle.properties'),
    `android.useAndroidX=true
android.nonTransitiveRClass=true
org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
`
  );

  writeSync(
    path.join(projectDir, 'app/build.gradle'),
    `plugins {
    id 'com.android.application'
}

android {
    namespace '${pkg}'
    compileSdk 34

    defaultConfig {
        applicationId "${pkg}"
        minSdk 24
        targetSdk 34
        versionCode ${build.versionCode}
        versionName "${escapeXml(build.version)}"
    }

    buildTypes {
        release {
            minifyEnabled false
            proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro'
        }
    }

    compileOptions {
        sourceCompatibility JavaVersion.VERSION_17
        targetCompatibility JavaVersion.VERSION_17
    }
}

dependencies {
    implementation 'androidx.appcompat:appcompat:1.6.1'
    implementation 'androidx.webkit:webkit:1.10.0'
}
`
  );

  writeSync(
    path.join(projectDir, 'app/proguard-rules.pro'),
    `# Add project specific ProGuard rules here.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
`
  );
}

async function writeWebAssets(projectDir, build, submission) {
  const webRoot = path.join(projectDir, 'app/src/main/assets');
  await fsp.mkdir(webRoot, { recursive: true });

  if (submission.kind === 'zip') {
    const entries = submission.entries;
    const indexEntry = entries.find((e) => /(^|\/)index\.html?$/i.test(e.entryName));
    const baseDir = indexEntry.entryName.replace(/[^/]*$/, ''); // '' or 'path/to/'
    if (baseDir) {
      build.warnings.push(
        `index.html was located inside "${baseDir.replace(/\/$/, '')}/" — the folder was flattened to the web root.`
      );
    }
    let written = 0;
    for (const e of entries) {
      let rel = e.entryName;
      if (baseDir && rel.startsWith(baseDir)) rel = rel.slice(baseDir.length);
      if (!rel || rel.endsWith('/')) continue;
      if (e === indexEntry) rel = 'index.html'; // normalise index.htm -> index.html
      const dest = path.join(webRoot, rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, e.getData());
      written++;
    }
    return written;
  }

  if (submission.kind === 'html') {
    let written = 0;
    for (const f of submission.files) {
      let name = safeBaseName(f.originalname) || `file-${written}`;
      if (/\.html?$/i.test(name)) name = 'index.html';
      await fsp.copyFile(f.path, path.join(webRoot, name));
      written++;
    }
    return written;
  }

  // code mode
  const body = build._body;
  const css = String(body.css || '').trim();
  const js = String(body.js || '').trim();
  let doc = String(body.html || '').trim();
  let written = 0;

  // Wrap bare markup in a minimal HTML shell first, so the CSS/JS injections
  // land inside <head> / <body> instead of the middle of the document.
  if (!/<!DOCTYPE|<html/i.test(doc)) {
    doc = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeXml(build.appName)}</title>
</head>
<body>
${doc}
</body>
</html>`;
  }

  if (css) {
    await fsp.writeFile(path.join(webRoot, 'style.css'), css, 'utf8');
    written++;
    const link = '  <link rel="stylesheet" href="style.css">';
    doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, `${link}\n</head>`) : `${link}\n${doc}`;
  }
  if (js) {
    await fsp.writeFile(path.join(webRoot, 'script.js'), js, 'utf8');
    written++;
    const tag = '  <script src="script.js"></script>';
    doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, `${tag}\n</body>`) : `${doc}\n${tag}`;
  }
  await fsp.writeFile(path.join(webRoot, 'index.html'), doc, 'utf8');
  written++;
  return written;
}

function writeJavaAndResources(projectDir, build) {
  const pkg = build.packageName;
  const pkgPath = pkg.split('.').join('/');

  const java = `package ${pkg};

import android.annotation.SuppressLint;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;

/**
 * WebView wrapper generated by HTML2APK Converter.
 * Loads the packaged web app from file:///android_asset/index.html
 */
public class MainActivity extends AppCompatActivity {

    private WebView webView;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.webview);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setBuiltInZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(false);

        webView.setWebViewClient(new WebViewClient());
        webView.loadUrl("file:///android_asset/index.html");

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });
    }
}
`;
  writeSync(path.join(projectDir, `app/src/main/java/${pkgPath}/MainActivity.java`), java);

  writeSync(
    path.join(projectDir, 'app/src/main/res/layout/activity_main.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent"
    android:layout_height="match_parent">

    <WebView
        android:id="@+id/webview"
        android:layout_width="match_parent"
        android:layout_height="match_parent" />
</FrameLayout>
`
  );

  writeSync(
    path.join(projectDir, 'app/src/main/res/values/strings.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${escapeXml(build.appName)}</string>
</resources>
`
  );

  writeSync(
    path.join(projectDir, 'app/src/main/res/values/colors.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="brand">#6366F1</color>
    <color name="black">#FF000000</color>
    <color name="white">#FFFFFFFF</color>
</resources>
`
  );

  writeSync(
    path.join(projectDir, 'app/src/main/res/values/styles.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="Theme.HTML2APK" parent="Theme.AppCompat.NoActionBar">
        <item name="colorPrimary">@color/brand</item>
        <item name="android:windowBackground">@color/black</item>
    </style>
</resources>
`
  );

  // launcher icon
  const iconFile = (build._files.icon || [])[0];
  const mipmapDir = path.join(projectDir, 'app/src/main/res/mipmap-xxxhdpi');
  fs.mkdirSync(mipmapDir, { recursive: true });
  if (iconFile && /^image\/(png|jpeg|jpg)$/i.test(iconFile.mimetype)) {
    const ext = /png/i.test(iconFile.mimetype) ? 'png' : 'jpg';
    fs.copyFileSync(iconFile.path, path.join(mipmapDir, `ic_launcher.${ext}`));
    pushLog(build, `  Custom launcher icon applied (ic_launcher.${ext}).`);
  } else {
    fs.writeFileSync(path.join(mipmapDir, 'ic_launcher.png'), FALLBACK_ICON);
    if (iconFile) build.warnings.push('Unsupported icon format — the default launcher icon was used.');
  }
}

function writeInfoFiles(projectDir, build) {
  const info = {
    generator: 'HTML2APK Converter',
    generatedAt: new Date().toISOString(),
    appName: build.appName,
    packageName: build.packageName,
    version: build.version,
    versionCode: build.versionCode,
    note: 'This is a generated Android WebView wrapper project. Open it in Android Studio and run "Build > Build Bundle(s) / APK(s) > Build APK(s)" to produce a real installable APK.',
  };
  writeSync(path.join(projectDir, 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
  writeSync(
    path.join(projectDir, 'README.md'),
    `# ${build.appName}

Generated by **HTML2APK Converter**.

- Package: \`${build.packageName}\`
- Version: \`${build.version}\` (code ${build.versionCode})

## How to build a real APK
1. Open this folder in **Android Studio**.
2. Let Gradle sync.
3. \`Build > Build Bundle(s) / APK(s) > Build APK(s)\`.
4. The signed debug APK appears in \`app/build/outputs/apk/debug/\`.

Your web app lives in \`app/src/main/assets/\` and is loaded by \`MainActivity.java\`
inside a full-screen \`WebView\`.
`
  );
}

/* -------------------------------------------------------------- zip helper */

function zipDirectory(srcDir, outFile) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outFile);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', () => resolve(archive.pointer()));
    archive.on('warning', (err) => (err.code === 'ENOENT' ? null : reject(err)));
    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(srcDir, false);
    archive.finalize();
  });
}

function writeSync(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/* ------------------------------------------------------------ serialising */

function serialize(build) {
  return {
    id: build.id,
    status: build.status,
    progress: build.progress,
    currentStage: build.currentStage,
    stages: build.stages,
    logs: build.logs,
    warnings: build.warnings,
    errors: build.errors,
    error: build.error || null,
    appName: build.appName,
    packageName: build.packageName,
    version: build.version,
    versionCode: build.versionCode,
    artifacts:
      build.status === 'success'
        ? {
            sizeLabel: formatBytes(build.artifacts.size),
            size: build.artifacts.size,
            files: build.artifacts.files,
            zipUrl: `/api/build/${build.id}/download`,
            apkUrl: `/api/build/${build.id}/apk`,
          }
        : null,
  };
}

/* --------------------------------------------------------------- lifecycle */

async function cleanupUploads(files) {
  const all = [...(files.files || []), ...(files.icon || [])];
  await Promise.all(
    all.map((f) => fsp.unlink(f.path).catch(() => {}))
  );
}

async function teardown(build) {
  await cleanupUploads(build._files || {});
  // keep artifacts on disk so the user can download them
}

// Periodic cleanup of stale build records (older than 2 hours).
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, build] of builds) {
    if (build.createdAt < cutoff && build.status !== 'running') {
      builds.delete(id);
      fsp.rm(path.join(BUILD_DIR, id), { recursive: true, force: true }).catch(() => {});
    }
  }
}, 15 * 60 * 1000);

/* ------------------------------------------------------------------- boot */

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ ok: false, errors: [`Upload error: ${err.message}`], warnings: [] });
  }
  console.error(err);
  res.status(500).json({ ok: false, errors: ['Internal server error.'], warnings: [] });
});

app.listen(PORT, () => {
  console.log('');
  console.log('  \u250C\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2510');
  console.log('  \u2502  HTML2APK Converter is running           \u2502');
  console.log('  \u2514\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2518');
  console.log(`     Local:  http://localhost:${PORT}`);
  console.log('');
});
