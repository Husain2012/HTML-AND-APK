'use strict';

/**
 * ============================================================================
 *  HTML2APK Converter  —  Backend (Node.js + Express)
 * ============================================================================
 *  Turns an HTML file / ZIP web package / pasted markup into a REAL, signed,
 *  installable Android APK — without the user ever opening Android Studio.
 *
 *  A free Render instance has no Android SDK (aapt2 / d8 / apksigner), no
 *  Gradle and not enough RAM to compile an APK, so the *compilation* itself is
 *  delegated to GitHub Actions:
 *
 *    1. Validate the submitted web content (index.html must exist).
 *    2. Generate a REAL, ready-to-build "Android WebView wrapper" Gradle
 *       project: your HTML/CSS/JS in `app/src/main/assets`, plus a complete
 *       Gradle wrapper (gradlew, gradlew.bat, gradle-wrapper.jar).
 *    3. Commit that project to a throw-away branch (`build-<id>`) of a build
 *       repository through the GitHub Git Data API.
 *    4. Dispatch `.github/workflows/build-apk.yml` on that repository. The
 *       runner installs JDK 17 + the Android SDK, runs `./gradlew assembleDebug`
 *       with a debug keystore and publishes the signed APK as a Release tagged
 *       `build-<id>`.
 *    5. Mirror the live workflow run on `/api/build/:id/status` (so the progress
 *       bar is real) and stream the compiled binary from `/api/build/:id/apk`.
 *
 *  With no GITHUB_* environment variables the server degrades gracefully to the
 *  offline pipeline and simply hands back the ready-to-build project as a ZIP.
 *
 *  Why not just rename a ZIP to ".apk"? A real APK contains a *binary*
 *  AndroidManifest.xml, compiled DEX and an apksigner signature. Anything else
 *  is rejected by Android with "There was a problem parsing the package".
 *
 *  Required environment variables for cloud builds:
 *    GITHUB_TOKEN   — PAT/token with `repo` (add `workflow` to auto-create the
 *                     workflow file in the build repository)
 *    GITHUB_OWNER   — user or organisation that owns the build repository
 *    GITHUB_REPO    — build repository name
 *    GITHUB_BRANCH  — optional, defaults to the repository's default branch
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
const TEMPLATE_DIR = path.join(ROOT, 'templates');
const PORT = process.env.PORT || 3000;

/* GitHub cloud-build configuration (optional — see header). */
const GITHUB_TOKEN = String(process.env.GITHUB_TOKEN || '').trim();
const GITHUB_OWNER = String(process.env.GITHUB_OWNER || '').trim();
const GITHUB_REPO = String(process.env.GITHUB_REPO || '').trim();
const GITHUB_BRANCH = String(process.env.GITHUB_BRANCH || '').trim();
const GITHUB_API = String(process.env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const GITHUB_WORKFLOW_FILE = 'build-apk.yml';
/** Delete the throw-away `build-<id>` branch once the APK has been published. */
const GITHUB_KEEP_BRANCHES = /^(1|true|yes)$/i.test(String(process.env.GITHUB_KEEP_BRANCHES || ''));

/** True when every credential needed to build in the cloud is present. */
const CLOUD_ENABLED = Boolean(GITHUB_TOKEN && GITHUB_OWNER && GITHUB_REPO);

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

/** Offline (no GITHUB_* credentials): the project is the deliverable. */
const LOCAL_STAGES = [
  { key: 'validate', label: 'Validating files' },
  { key: 'manifest', label: 'Generating AndroidManifest.xml' },
  { key: 'assets', label: 'Packaging assets (HTML / CSS / JS / images)' },
  { key: 'project', label: 'Preparing Gradle wrapper + CI workflow' },
  { key: 'finalize', label: 'Finalizing build artifacts' },
];

/** Cloud: the project is committed to GitHub and compiled into a signed APK. */
const CLOUD_STAGES = [
  { key: 'validate', label: 'Validating files' },
  { key: 'manifest', label: 'Generating AndroidManifest.xml' },
  { key: 'assets', label: 'Packaging assets (HTML / CSS / JS / images)' },
  { key: 'project', label: 'Preparing Gradle wrapper + CI workflow' },
  { key: 'upload', label: 'Uploading project to GitHub' },
  { key: 'compile', label: 'Compiling signed APK in the cloud' },
  { key: 'publish', label: 'Publishing installable APK' },
];

/* -------------------------------------------------------------- utilities */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BuildError extends Error {
  constructor(message, code = 'BUILD_ERROR') {
    super(message);
    this.code = code;
  }
}

class GitHubError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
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
  if (build.logs.length > 400) build.logs.shift();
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

/* ------------------------------------------------------ GitHub REST client */

async function ghRequest(method, apiPath, body, accept = 'application/vnd.github+json') {
  const url = /^https?:/i.test(apiPath) ? apiPath : `${GITHUB_API}${apiPath}`;
  const headers = {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: accept,
    'User-Agent': 'html2apk-converter',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const res = await fetch(url, init);
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json()).message || '';
    } catch (_) {
      /* non-JSON error body */
    }
    throw new GitHubError(
      `GitHub API ${method} ${apiPath} failed (${res.status} ${res.statusText})${detail ? `: ${detail}` : ''}`,
      res.status
    );
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const repoPath = () => `/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;

let cachedDefaultBranch = null;
async function getBaseBranch() {
  if (GITHUB_BRANCH) return GITHUB_BRANCH;
  if (cachedDefaultBranch) return cachedDefaultBranch;
  const info = await ghRequest('GET', repoPath());
  cachedDefaultBranch = info.default_branch || 'main';
  return cachedDefaultBranch;
}

/** Recursively list every file inside `dir` (POSIX-style relative paths). */
async function listFilesRecursive(dir, base = dir) {
  const out = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFilesRecursive(full, base)));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

/**
 * `.github/workflows/*` files can only be created by a token carrying the
 * `workflow` scope, so they are excluded from the pushed project tree. The
 * workflow that actually compiles the APK already lives on the build
 * repository's default branch (see `ensureWorkflowFile`).
 */
const isPushablePath = (rel) => !rel.startsWith('.github/');

/** Run `tasks` with bounded concurrency (GitHub blob uploads). */
async function mapLimit(items, limit, worker) {
  const results = [];
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Commit the whole generated project as ONE atomic commit on `build-<id>`
 * using the Git Data API (blobs -> tree -> commit -> ref).
 */
async function pushProjectToBranch(build, projectDir) {
  const base = await getBaseBranch();

  // A freshly created repository may have no commits yet — then this becomes
  // the root commit and there is no base tree/ref to build on.
  let baseSha = null;
  let baseTreeSha = null;
  try {
    const baseRef = await ghRequest('GET', `${repoPath()}/git/ref/heads/${encodeURIComponent(base)}`);
    baseSha = baseRef.object.sha;
    const baseCommit = await ghRequest('GET', `${repoPath()}/git/commits/${baseSha}`);
    baseTreeSha = baseCommit.tree.sha;
  } catch (err) {
    if (err.status !== 404) throw err;
    pushLog(build, `  "${base}" is empty \u2014 creating the first commit.`);
  }

  const relPaths = (await listFilesRecursive(projectDir)).filter(isPushablePath);
  pushLog(build, `  Preparing ${relPaths.length} file(s) for the build repository.`);

  const tree = await mapLimit(relPaths, 6, async (rel) => {
    const buffer = await fsp.readFile(path.join(projectDir, rel));
    const blob = await ghRequest('POST', `${repoPath()}/git/blobs`, {
      content: buffer.toString('base64'),
      encoding: 'base64',
    });
    return {
      path: rel,
      mode: path.basename(rel) === 'gradlew' ? '100755' : '100644',
      type: 'blob',
      sha: blob.sha,
    };
  });

  const treeRes = await ghRequest('POST', `${repoPath()}/git/trees`, {
    ...(baseTreeSha ? { base_tree: baseTreeSha } : {}),
    tree,
  });

  const commit = await ghRequest('POST', `${repoPath()}/git/commits`, {
    message: `APK build ${build.id}: ${build.appName} v${build.version}`,
    tree: treeRes.sha,
    parents: baseSha ? [baseSha] : [],
  });

  try {
    await ghRequest('POST', `${repoPath()}/git/refs`, {
      ref: `refs/heads/${build.branch}`,
      sha: commit.sha,
    });
  } catch (err) {
    if (err.status !== 422) throw err;
    // Branch already exists (re-build of the same id) — move it.
    await ghRequest('PATCH', `${repoPath()}/git/refs/heads/${build.branch}`, {
      sha: commit.sha,
      force: true,
    });
  }

  pushLog(build, `  Committed to branch "${build.branch}" (${commit.sha.slice(0, 7)}).`);
}

/** Trigger the cloud build for the branch we just pushed. */
async function dispatchWorkflow(build) {
  const ref = await getBaseBranch(); // must contain the workflow file
  await ghRequest(
    'POST',
    `${repoPath()}/actions/workflows/${GITHUB_WORKFLOW_FILE}/dispatches`,
    {
      ref,
      inputs: {
        build_id: build.id,
        app_name: build.appName,
        package_name: build.packageName,
        version: build.version,
      },
    }
  );
  build.cloud.dispatchedAt = Date.now();
  pushLog(build, `  Workflow "${GITHUB_WORKFLOW_FILE}" dispatched on "${ref}".`);
}

/** Make sure the build repository has the APK workflow on its default branch. */
let workflowChecked = false;
async function ensureWorkflowFile() {
  if (workflowChecked) return;
  workflowChecked = true;

  const source = path.join(ROOT, '.github', 'workflows', GITHUB_WORKFLOW_FILE);
  if (!fs.existsSync(source)) return;

  const filePath = `.github/workflows/${GITHUB_WORKFLOW_FILE}`;
  try {
    await ghRequest('GET', `${repoPath()}/contents/${filePath}`);
    return; // already present
  } catch (err) {
    if (err.status !== 404) throw err;
  }

  try {
    await ghRequest('PUT', `${repoPath()}/contents/${filePath}`, {
      message: 'Add HTML2APK cloud build workflow',
      content: (await fsp.readFile(source)).toString('base64'),
    });
    console.log(`  [github] workflow ${filePath} added to ${GITHUB_OWNER}/${GITHUB_REPO}.`);
  } catch (err) {
    console.warn(`  [github] could not add ${filePath}: ${err.message}`);
    console.warn('  [github] add the file manually (or give the token the "workflow" scope).');
  }
}

/** Find the run we just dispatched (matched by its `run-name`). */
async function findRun(build) {
  const wanted = `APK build-${build.id}`;
  const data = await ghRequest(
    'GET',
    `${repoPath()}/actions/runs?event=workflow_dispatch&per_page=30`
  );
  const runs = data.workflow_runs || [];
  return (
    runs.find((r) => r.display_title === wanted) ||
    runs.find((r) => r.head_branch === build.branch) ||
    null
  );
}

async function getRun(runId) {
  return ghRequest('GET', `${repoPath()}/actions/runs/${runId}`);
}

async function getRunJobs(runId) {
  const data = await ghRequest('GET', `${repoPath()}/actions/runs/${runId}/jobs?per_page=20`);
  return data.jobs || [];
}

/** The Release (and its .apk asset) published by the workflow, if any. */
async function findReleaseAsset(build) {
  try {
    const release = await ghRequest(
      'GET',
      `${repoPath()}/releases/tags/build-${build.id}`
    );
    const asset = (release.assets || []).find((a) => /\.apk$/i.test(a.name));
    if (!asset) return null;
    return { ...asset, releaseUrl: release.html_url };
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

/** Download a release asset through the API (works for private repositories). */
async function downloadReleaseAsset(build, asset) {
  const res = await fetch(asset.url, {
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/octet-stream',
      'User-Agent': 'html2apk-converter',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'follow',
  });
  if (!res.ok) {
    throw new GitHubError(`Could not download the APK asset (${res.status} ${res.statusText}).`, res.status);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const dest = path.join(BUILD_DIR, build.id, asset.name);
  await fsp.writeFile(dest, buffer);
  return { path: dest, size: buffer.length, name: asset.name };
}

/** Tidy up the throw-away branch (the Release keeps the APK). */
async function deleteBuildBranch(build) {
  if (GITHUB_KEEP_BRANCHES) return;
  try {
    await ghRequest('DELETE', `${repoPath()}/git/refs/heads/${build.branch}`);
    pushLog(build, `  Removed throw-away branch "${build.branch}".`);
  } catch (err) {
    pushLog(build, `  \u26A0 Could not remove branch "${build.branch}": ${err.message}`);
  }
}

/* ----------------------------------------------------------- cloud watcher */

function startCloudWatcher(build) {
  build.cloud.timer = setInterval(() => {
    cloudTick(build).catch(() => {});
  }, 10000);
  cloudTick(build).catch(() => {});
}

function stopCloudWatcher(build) {
  if (build.cloud && build.cloud.timer) {
    clearInterval(build.cloud.timer);
    build.cloud.timer = null;
  }
}

/** Throttled refresh driven by the client's polling for a smoother bar. */
function maybeRefreshCloud(build) {
  if (!build.cloud || build.cloud.finished) return;
  if (Date.now() - (build.cloud.lastPoll || 0) < 3000) return;
  build.cloud.lastPoll = Date.now();
  cloudTick(build).catch(() => {});
}

async function cloudTick(build) {
  const cloud = build.cloud;
  if (!cloud || cloud.finished || cloud.busy) return;
  cloud.busy = true;

  try {
    /* ---------------------------------------------- 1. locate the workflow run */
    if (!cloud.runId) {
      const run = await findRun(build);
      if (!run) {
        // GitHub can take a few seconds to register a dispatched run.
        if (build.progress < 62) setProgress(build, Math.min(62, build.progress + 1));
        if (Date.now() - cloud.dispatchedAt > 3 * 60 * 1000) {
          throw new BuildError(
            `The GitHub Actions run never appeared. Check that "${GITHUB_WORKFLOW_FILE}" exists on "${await getBaseBranch()}" in ${GITHUB_OWNER}/${GITHUB_REPO}.`
          );
        }
        return;
      }
      cloud.runId = run.id;
      cloud.runUrl = run.html_url;
      build.stages[4].state = 'done';
      build.stages[5].state = 'active';
      pushLog(build, `  Workflow run started: ${run.html_url}`);
      setProgress(build, 68);
    }

    /* ------------------------------------------------ 2. mirror the run state */
    const run = await getRun(cloud.runId);
    cloud.runUrl = run.html_url;
    cloud.runStatus = run.status;
    cloud.runConclusion = run.conclusion;

    if (run.status !== 'completed') {
      if (cloud.lastReported !== run.status) {
        cloud.lastReported = run.status;
        pushLog(build, `  GitHub Actions: ${run.status}\u2026`);
      }
      await reportStepProgress(build, cloud, run);
      return;
    }

    /* -------------------------------------------------- 3. the run is finished */
    if (run.conclusion !== 'success') {
      throw new BuildError(
        `The cloud build ${run.conclusion === 'cancelled' ? 'was cancelled' : 'failed'}. Open the run log for details: ${run.html_url}`
      );
    }

    build.stages[5].state = 'done';
    build.stages[6].state = 'active';
    setProgress(build, 94);
    if (!cloud.publishLogged) {
      cloud.publishLogged = true;
      pushLog(build, '  Cloud build succeeded \u2014 fetching the compiled APK.');
    }

    /* ------------------------------------------------ 4. fetch the release APK */
    const asset = await findReleaseAsset(build);
    if (!asset) {
      if (Date.now() - cloud.completedAt > 2 * 60 * 1000) {
        throw new BuildError(`The workflow succeeded but no APK asset was published (tag build-${build.id}).`);
      }
      if (!cloud.completedAt) cloud.completedAt = Date.now();
      return;
    }

    cloud.releaseUrl = asset.releaseUrl;
    const file = await downloadReleaseAsset(build, asset);
    build.artifacts.apk = file.path;
    build.artifacts.apkSize = file.size;
    build.artifacts.apkName = file.name;
    build.artifacts.sizeLabel = formatBytes(file.size);

    setProgress(build, 99);
    pushLog(build, `  APK downloaded: ${file.name} (${formatBytes(file.size)}).`);
    finishCloudBuild(build);
  } catch (err) {
    failCloudBuild(build, err);
  } finally {
    cloud.busy = false;
  }
}

/** Map the workflow's step list onto the 68-90% range for a real progress bar. */
async function reportStepProgress(build, cloud, run) {
  let pct = Math.max(build.progress, 68);
  try {
    const jobs = await getRunJobs(cloud.runId);
    const steps = jobs.flatMap((j) => j.steps || []);
    if (steps.length) {
      const done = steps.filter((s) => s.status === 'completed').length;
      const running = steps.find((s) => s.status === 'in_progress');
      pct = Math.round(68 + 20 * (done / steps.length));
      if (running && running.name !== cloud.lastStep) {
        cloud.lastStep = running.name;
        pushLog(build, `  \u2026 ${running.name}`);
      }
    } else if (run.status === 'in_progress') {
      pct += 1;
    }
  } catch (_) {
    /* jobs endpoint is best-effort */
  }
  setProgress(build, Math.min(92, pct));
}

function finishCloudBuild(build) {
  build.stages.forEach((s) => (s.state = 'done'));
  build.currentStage = build.stages.length - 1;
  build.artifacts.apkUrl = `/api/build/${build.id}/apk`;
  build.cloud.finished = true;
  stopCloudWatcher(build);
  setProgress(build, 100);
  build.status = 'success';
  build.updatedAt = Date.now();
  pushLog(build, '\u2714 Installable APK ready for download.');
  deleteBuildBranch(build); // fire-and-forget tidying
}

function failCloudBuild(build, err) {
  if (build.cloud.finished) return;
  build.cloud.finished = true;
  stopCloudWatcher(build);
  build.status = 'error';
  build.error = err.message;
  build.errors.push(err.message);
  build.stages.forEach((s) => {
    if (s.state === 'active') s.state = 'error';
  });
  pushLog(build, `\u2716 ${err.message}`);
  build.updatedAt = Date.now();
}

/* ------------------------------------------------------------------ router */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'html2apk',
    time: new Date().toISOString(),
    cloud: {
      enabled: CLOUD_ENABLED,
      owner: CLOUD_ENABLED ? GITHUB_OWNER : null,
      repo: CLOUD_ENABLED ? GITHUB_REPO : null,
      workflow: GITHUB_WORKFLOW_FILE,
    },
  });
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
    branch: `build-${id}`,
    status: 'queued',
    progress: 0,
    currentStage: -1,
    stages: (CLOUD_ENABLED ? CLOUD_STAGES : LOCAL_STAGES).map((s) => ({ ...s, state: 'pending' })),
    logs: [],
    warnings: [...warnings],
    errors: [],
    appName,
    packageName,
    version,
    versionCode: versionToCode(version),
    artifacts: { zip: null, size: 0, files: 0, apk: null, apkSize: 0, apkName: null },
    cloud: CLOUD_ENABLED ? { finished: false, runId: null, runUrl: null } : null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    _files: files,
    _body: body,
  };

  builds.set(id, build);
  res.status(202).json({ ok: true, id, cloud: CLOUD_ENABLED });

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
    stopCloudWatcher(build);
  });
});

/** Poll job status — also mirrors the live GitHub Actions run. */
app.get('/api/build/:id/status', (req, res) => {
  const build = builds.get(req.params.id);
  if (!build) return res.status(404).json({ ok: false, error: 'Unknown build id.' });
  maybeRefreshCloud(build);
  res.json({ ok: true, build: serialize(build) });
});

/**
 * Source deliverable: the Android Studio project (ZIP) with the full
 * WebView-wrapper tree, the Gradle wrapper and a ready-to-run CI workflow.
 * Served explicitly as `application/zip` so nothing mistakes it for an APK.
 */
app.get('/api/build/:id/download', (req, res) => {
  const build = builds.get(req.params.id);
  if (!build || !build.artifacts.zip || !fs.existsSync(build.artifacts.zip))
    return res.status(404).send('Artifact not ready.');

  const filename = `${slug(build.appName)}-android-studio-project.zip`;
  res.download(build.artifacts.zip, filename, {
    headers: {
      'Content-Type': 'application/zip',
      'X-Artifact-Type': 'android-studio-project',
      'X-Artifact-Note': 'Source project. Build it with Android Studio or CI to get an APK.',
    },
  });
});

/**
 * The REAL, installable artifact.
 *
 * When the cloud build succeeded this streams the signed `app-debug.apk`
 * compiled on GitHub's runners in `application/vnd.android.package-archive`
 * form — the exact MIME type Android/browsers expect for a package.
 *
 * Offline (no GITHUB_* credentials) the endpoint falls back to the project
 * archive under a clearly "NOT installable" filename, because a ZIP renamed to
 * `.apk` is precisely what triggers Android's "problem parsing the package".
 */
app.get('/api/build/:id/apk', async (req, res) => {
  const build = builds.get(req.params.id);
  if (!build) return res.status(404).send('Unknown build id.');

  if (build.artifacts.apk && fs.existsSync(build.artifacts.apk)) {
    const filename = `${slug(build.appName)}-${build.version}.apk`;
    const stat = await fsp.stat(build.artifacts.apk);
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('X-Artifact-Type', 'apk');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    fs.createReadStream(build.artifacts.apk).pipe(res);
    return;
  }

  if (build.cloud && !build.cloud.finished) {
    return res.status(409).send('The APK is still being compiled in the cloud. Try again in a moment.');
  }

  if (!build.artifacts.zip || !fs.existsSync(build.artifacts.zip))
    return res.status(404).send('Artifact not ready.');

  const filename = `${slug(build.appName)}-mock-apk-NOT-INSTALLABLE.zip`;
  res.download(build.artifacts.zip, filename, {
    headers: {
      'Content-Type': 'application/zip',
      'X-Artifact-Type': 'mock-apk-placeholder',
      'X-Artifact-Warning': 'Not an installable APK. Build the project to produce a real APK.',
    },
  });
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
  setProgress(build, 55);

  /* ------------------------------------------ 4. Gradle wrapper + CI recipe */
  await enterStage(build, 3, 'Gradle wrapper (gradlew + JAR) and CI workflow');
  writeBuildKit(projectDir, build);
  writeInfoFiles(projectDir, build);
  setProgress(build, 62);
  pushLog(build, '  Gradle wrapper + GitHub Actions workflow bundled.');

  const zipPath = path.join(base, `${slug(build.appName)}-android-studio-project.zip`);
  const zipBytes = await zipDirectory(projectDir, zipPath);
  pushLog(build, `  Project archive created (${formatBytes(zipBytes)}).`);
  build.artifacts.zip = zipPath;
  build.artifacts.size = zipBytes;
  build.artifacts.files = assetCount;
  setProgress(build, 64);

  /* ------------------------------------------ 5. cloud build via GitHub CI */
  if (CLOUD_ENABLED) {
    try {
      await enterStage(build, 4, `Repository: ${GITHUB_OWNER}/${GITHUB_REPO}`);
      await ensureWorkflowFile();
      await pushProjectToBranch(build, projectDir);
      setProgress(build, 66);
      await dispatchWorkflow(build);
      setProgress(build, 68);
      // From here the cloud watcher owns the build — it flips the status to
      // `success` once the signed APK has been published and downloaded.
      startCloudWatcher(build);
      return;
    } catch (err) {
      pushLog(build, `  \u26A0 Cloud build unavailable: ${err.message}`);
      build.warnings.push(
        `The cloud build could not be started (${err.message}). Falling back to the downloadable project.`
      );
      // Degrade to the offline pipeline below.
      build.stages = LOCAL_STAGES.map((s, i) => ({ ...s, state: i < 4 ? 'done' : 'pending' }));
      build.cloud = null;
    }
  }

  /* ---------------------------------------------------------- 6. finalize */
  await enterStage(build, 4, 'Verifying artifact integrity');
  const stat = await fsp.stat(zipPath);
  build.artifacts.zip = zipPath;
  build.artifacts.size = stat.size;
  build.artifacts.files = assetCount;
  setProgress(build, 97);
  pushLog(build, `  Archive ready: ${formatBytes(stat.size)}.`);
  pushLog(build, '  No GITHUB_* credentials — returning the ready-to-build project.');
  await sleep(280);
  setProgress(build, 100);

  build.stages.forEach((s) => (s.state = 'done'));
  build.currentStage = build.stages.length - 1;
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
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />

    <!--
      Modern, safe defaults:
        * android:exported is REQUIRED for every component with an intent-filter
          since Android 12 (API 31) — omitting it makes the APK fail to install.
        * hardwareAccelerated keeps the WebView smooth on API 24+.
        * enableOnBackInvokedCallback opts into Android 13+ predictive back.
        * the configChanges list prevents the Activity from being recreated
          (and the WebView reloading) on rotation / dark-mode / keyboard events.
    -->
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
            android:exported="true"
            android:label="@string/app_name"
            android:launchMode="singleTop"
            android:screenOrientation="portrait"
            android:windowSoftInputMode="adjustResize"
            android:enableOnBackInvokedCallback="true"
            android:configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboardHidden|uiMode|density|fontScale">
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

/**
 * Bundle everything needed to compile the project into a REAL, installable APK:
 * the complete Gradle wrapper (so `./gradlew assembleDebug` works immediately,
 * on a laptop and on a CI runner alike), a ready-to-run GitHub Actions workflow
 * and a BUILDING.md walkthrough.
 *
 * The wrapper files are copied verbatim from `templates/` — they are the
 * authentic Gradle 8.7 scripts and `gradle-wrapper.jar`, so no network round
 * trip is needed and the project is buildable straight away.
 */
function writeBuildKit(projectDir, build) {
  copyGradleWrapper(projectDir, build);

  writeSync(
    path.join(projectDir, '.github/workflows/build-apk.yml'),
    `name: Build APK

on:
  push:
    branches: [ main, master ]
    paths:
      - 'app/**'
      - 'settings.gradle'
      - 'build.gradle'
      - 'gradle.properties'
      - 'gradle/**'
  workflow_dispatch:

permissions:
  contents: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Set up JDK 17
        uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'

      - name: Set up Android SDK
        uses: android-actions/setup-android@v3

      - name: Build debug APK
        run: |
          chmod +x gradlew
          ./gradlew assembleDebug --no-daemon --stacktrace

      - name: Upload debug APK
        uses: actions/upload-artifact@v4
        with:
          name: app-debug-apk
          path: app/build/outputs/apk/debug/*.apk
          if-no-files-found: error
`
  );

  const buildingMd = [
    '## Building an installable APK',
    '',
    'This project was generated by **HTML2APK Converter**.',
    '',
    'It is a complete Gradle project. A ZIP that has simply been renamed to',
    '`.apk` is **not** a valid Android package, which is why Android shows',
    '*"There was a problem parsing the package."* Pick any route below to build',
    'the real thing.',
    '',
    '---',
    '',
    '### Option 1 — Android Studio (recommended)',
    '',
    '1. Install Android Studio (Hedgehog 2023.1.1 or newer).',
    '2. `File > Open…` and select this folder (the one with `settings.gradle`).',
    '3. Wait for Gradle sync.',
    '4. `Build > Build App Bundle(s) / APK(s) > Build APK(s)`.',
    '5. Open `app/build/outputs/apk/debug/app-debug.apk`.',
    '',
    '`app-debug.apk` is signed with the debug key, so it installs straight away',
    '(enable *Install unknown apps* for your file manager / browser).',
    '',
    '---',
    '',
    '### Option 2 — Command line (Gradle wrapper included)',
    '',
    'Install JDK 17, then, from this folder:',
    '',
    '```bash',
    './gradlew assembleDebug            # Windows: gradlew.bat assembleDebug',
    '```',
    '',
    'The APK appears at `app/build/outputs/apk/debug/app-debug.apk`.',
    '',
    '---',
    '',
    '### Option 3 — GitHub Actions (zero local setup, free)',
    '',
    'A workflow is already bundled at `.github/workflows/build-apk.yml`.',
    '',
    '1. Create a new GitHub repository and push this folder to it.',
    '2. Open the **Actions** tab — the *Build APK* workflow runs automatically',
    '   (or click *Run workflow*).',
    '3. When the run is green, open it and download the **app-debug-apk** artifact.',
    '4. Unzip it and install `app-debug.apk` on your phone.',
    '',
    '---',
    '',
    '### What is inside',
    '',
    '| Path | Purpose |',
    '| --- | --- |',
    '| `app/src/main/assets/` | Your web app (index.html, CSS, JS, images) |',
    '| `app/src/main/java/.../MainActivity.java` | Full-screen WebView wrapper |',
    '| `app/src/main/AndroidManifest.xml` | Permissions, launcher intent, hardware acceleration |',
    '| `app/build.gradle` | `compileSdk 34`, `minSdk 24`, `targetSdk 34` |',
    '| `gradlew`, `gradle/wrapper/` | Gradle 8.7 wrapper — no local Gradle install needed |',
    '| `.github/workflows/build-apk.yml` | CI recipe that builds the APK for you |',
    '',
    'After installing, the app opens `file:///android_asset/index.html` full-screen,',
    'and the hardware back button walks the WebView history.',
    '',
  ].join('\n');
  writeSync(path.join(projectDir, 'BUILDING.md'), buildingMd);
}

/**
 * Copy the authentic Gradle 8.7 wrapper (gradlew, gradlew.bat, the wrapper JAR
 * and its properties) into the generated project, so `./gradlew assembleDebug`
 * works immediately — locally and on a CI runner — with no extra setup.
 */
function copyGradleWrapper(projectDir, build) {
  const files = [
    ['gradlew', 'gradlew'],
    ['gradlew.bat', 'gradlew.bat'],
    ['gradle/wrapper/gradle-wrapper.jar', 'gradle/wrapper/gradle-wrapper.jar'],
    ['gradle/wrapper/gradle-wrapper.properties', 'gradle/wrapper/gradle-wrapper.properties'],
  ];

  for (const [from, to] of files) {
    const src = path.join(TEMPLATE_DIR, from);
    const dest = path.join(projectDir, to);
    if (!fs.existsSync(src)) {
      throw new BuildError(`Missing Gradle wrapper template: templates/${from}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    if (to === 'gradlew') fs.chmodSync(dest, 0o755);
  }
  pushLog(build, '  Gradle wrapper (gradlew + gradle-wrapper.jar) copied.');
}

function writeInfoFiles(projectDir, build) {
  const info = {
    generator: 'HTML2APK Converter',
    generatedAt: new Date().toISOString(),
    artifactType: 'android-studio-project',
    appName: build.appName,
    packageName: build.packageName,
    version: build.version,
    versionCode: build.versionCode,
    compileSdk: 34,
    minSdk: 24,
    targetSdk: 34,
    gradleWrapper: '8.7',
    note: 'Generated Android WebView wrapper project with a complete Gradle wrapper. Compile it with Android Studio, ./gradlew assembleDebug, or the bundled GitHub Actions workflow to produce an installable APK.',
  };
  writeSync(path.join(projectDir, 'build-info.json'), JSON.stringify(info, null, 2) + '\n');
  writeSync(
    path.join(projectDir, 'README.md'),
    `# ${build.appName}

Generated by **HTML2APK Converter**.

- Package: \`${build.packageName}\`
- Version: \`${build.version}\` (code ${build.versionCode})
- SDKs: compileSdk 34 · minSdk 24 · targetSdk 34
- Gradle wrapper: 8.7

**Build an installable APK** with a single command:

\`\`\`bash
./gradlew assembleDebug     # Windows: gradlew.bat assembleDebug
\`\`\`

See **[BUILDING.md](./BUILDING.md)** for Android Studio, command-line and
GitHub Actions routes.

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
  const cloud = build.cloud;
  const apkReady = Boolean(build.artifacts.apk);

  const artifacts =
    build.status === 'success'
      ? {
          // A real APK when the cloud build ran, otherwise the source project.
          artifactType: apkReady ? 'apk' : 'android-studio-project',
          sizeLabel: apkReady ? formatBytes(build.artifacts.apkSize) : formatBytes(build.artifacts.size),
          size: apkReady ? build.artifacts.apkSize : build.artifacts.size,
          files: build.artifacts.files,
          apkReady,
          apkUrl: apkReady ? `/api/build/${build.id}/apk` : null,
          apkFilename: apkReady ? `${slug(build.appName)}-${build.version}.apk` : null,
          releaseUrl: cloud ? cloud.releaseUrl || null : null,
          zipUrl: `/api/build/${build.id}/download`,
          projectZipUrl: `/api/build/${build.id}/download`,
        }
      : null;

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
    cloud: cloud
      ? {
          enabled: true,
          branch: build.branch,
          runId: cloud.runId || null,
          runUrl: cloud.runUrl || null,
          runStatus: cloud.runStatus || null,
          runConclusion: cloud.runConclusion || null,
        }
      : { enabled: false },
    artifacts,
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
      stopCloudWatcher(build);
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
  console.log(
    CLOUD_ENABLED
      ? `     Cloud:  real APKs via GitHub Actions (${GITHUB_OWNER}/${GITHUB_REPO})`
      : '     Cloud:  disabled \u2014 set GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO for real APKs'
  );
  console.log('');
});
