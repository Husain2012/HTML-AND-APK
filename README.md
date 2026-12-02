# HTML2APK Converter

Turn an **HTML file**, a **ZIP web package**, or **pasted HTML/CSS/JS** into a **REAL, signed,
installable Android APK** — built automatically in the cloud, with no Android Studio on the
user's machine (and none on the server).

The Node/Express server runs on a host such as **Render**, which has no Android SDK (aapt2,
d8, apksigner), no Gradle and not enough RAM to compile an APK. So the *compilation* is
delegated to **GitHub Actions**:

1. The server generates a complete Android WebView-wrapper Gradle project (your web app in
   `app/src/main/assets/`, plus an authentic Gradle 8.7 wrapper).
2. It commits that project to a throw-away branch `build-<id>` of a **build repository** via
   the GitHub Git Data API.
3. It dispatches `.github/workflows/build-apk.yml`; the runner installs JDK 17 + the Android
   SDK, runs `./gradlew assembleDebug` with a debug keystore and publishes the signed APK as a
   **GitHub Release tagged `build-<id>`**.
4. `/api/build/:id/status` mirrors the live workflow run (the progress bar is real), and
   `/api/build/:id/apk` streams the compiled binary back — with the correct
   `application/vnd.android.package-archive` MIME type.

Without any `GITHUB_*` environment variables the server degrades gracefully: it still produces
the complete, ready-to-build project archive, and the UI explains how to build it.

> **Why not just rename a ZIP to `.apk`?** A real APK contains a *binary*
> AndroidManifest.xml, compiled DEX and an apksigner signature. Anything else is rejected by
> Android with *"There was a problem parsing the package"* — which is exactly why the cloud
> build exists.

---

## Cloud build setup (Render)

Create a **build repository** (a dedicated, throw-away repo is best, e.g. `html2apk-builds`),
then set these environment variables on Render:

| Variable | Required | Description |
| --- | --- | --- |
| `GITHUB_TOKEN` | yes | Personal access token (classic: `repo` + `workflow` scopes; fine-grained: *Contents: read & write*, *Actions: read & write*, *Workflows: write*) |
| `GITHUB_OWNER` | yes | User or organisation that owns the build repository |
| `GITHUB_REPO` | yes | Build repository name |
| `GITHUB_BRANCH` | no | Branch the workflow is dispatched from; defaults to the repository's default branch |
| `GITHUB_API` | no | API base URL, for GitHub Enterprise (`https://ghe.example.com/api/v3`) |
| `GITHUB_KEEP_BRANCHES` | no | Set to `1`/`true` to keep the throw-away `build-<id>` branches after a successful build (they are deleted by default) |

The workflow file itself is pushed to the build repository automatically on the first cloud
build (needs the `workflow` scope). If the token lacks it, add
[`.github/workflows/build-apk.yml`](.github/workflows/build-apk.yml) to the build repository's
default branch manually — the server will log a clear warning either way.

Verify the wiring with:

```bash
curl https://<your-render-service>/api/health
# { "ok": true, "cloud": { "enabled": true, "owner": "…", "repo": "…", "workflow": "build-apk.yml" } }
```

> GitHub Actions is free for public repositories; private repositories get 2,000 free
> minutes/month, and one debug APK build takes roughly two to four minutes.

---

## Requirements

- **Node.js 18+** (tested on Node 24) — uses the global `fetch`, no extra dependency needed
- An internet connection in the browser (Tailwind CSS + fonts are loaded from a CDN)

## Run it

```bash
cd "e:\xbox\New folder\MINECRAFT\TRAE\APK HTML"
npm install
npm start
```

Then open **http://localhost:3000**.

Set a different port with:

```bash
# PowerShell
$env:PORT=8080; npm start
```

## Project structure

```
.
├── server.js                    # Express backend + build worker + GitHub client
├── package.json
├── .github/workflows/
│   └── build-apk.yml            # Server-triggered cloud build (workflow_dispatch)
├── templates/                   # Authentic Gradle 8.7 wrapper, copied into every project
│   ├── gradlew
│   ├── gradlew.bat
│   └── gradle/wrapper/
│       ├── gradle-wrapper.jar
│       └── gradle-wrapper.properties
├── public/
│   └── index.html               # Single-file front-end (Tailwind, dark/light mode)
├── uploads/                     # Temporary upload staging (auto-cleared after each build)
└── builds/                      # Generated artifacts, one folder per build id
    └── <build-id>/
        ├── android-project/                     # The generated Gradle project
        │   ├── gradlew, gradle/wrapper/…        # Complete Gradle 8.7 wrapper
        │   ├── .github/workflows/build-apk.yml  # CI recipe for your own repo
        │   ├── BUILDING.md                      # How to build the APK
        │   └── app/src/main/assets/             # Your web app
        ├── <app>-android-studio-project.zip     # Downloadable project archive
        └── <name>-<build_id>.apk                # Downloaded release asset (cloud builds)
```

## How the build pipeline works

The front-end POSTs the form to `/api/build`, receives a job id, and polls
`/api/build/:id/status` every ~550 ms. The status endpoint is a thin mirror of the live GitHub
Actions run, so the progress bar reflects real compilation steps.

**Cloud build** (when `GITHUB_*` is configured):

| Stage | What happens |
| --- | --- |
| 1. Validating files | Checks the package name / version and confirms an `index.html` entry point exists |
| 2. Generating AndroidManifest.xml | Writes the manifest (compileSdk 34 / minSdk 24 / targetSdk 34), Gradle scripts and `gradle.properties` |
| 3. Packaging assets | Extracts the ZIP (or wraps pasted code) into `app/src/main/assets/`, writes `MainActivity.java` + resources |
| 4. Preparing Gradle wrapper + CI workflow | Copies the Gradle 8.7 wrapper into the project and zips the source archive |
| 5. Uploading project to GitHub | One atomic commit (Git Data API) onto branch `build-<id>` |
| 6. Compiling signed APK in the cloud | Dispatches the workflow and mirrors its steps (`/actions/runs/:id/jobs`) into the progress bar |
| 7. Publishing installable APK | Downloads the release asset and serves it from `/api/build/:id/apk` |

**Offline fallback** (no `GITHUB_*`): stages 1–4 run, then the archive is finalized and the
success card explains how to build the APK yourself.

## API

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET`  | `/api/health` | Liveness probe + cloud-build configuration summary |
| `POST` | `/api/validate` | Pre-flight validation (no build) |
| `POST` | `/api/build` | Start a build job → `{ ok, id, cloud }` |
| `GET`  | `/api/build/:id/status` | Job progress, stages, logs, warnings and the live Actions run URL |
| `GET`  | `/api/build/:id/apk` | **The compiled APK** (`application/vnd.android.package-archive`) when the cloud build succeeded |
| `GET`  | `/api/build/:id/download` | Download the generated Android Studio project `.zip` (`application/zip`) |

When the cloud build is unavailable, `/api/build/:id/apk` falls back to the source archive
under a clearly-marked "NOT installable" filename.

`POST /api/build` accepts `multipart/form-data`:

- `files` — one or more `.html` / `.zip` / asset files
- `icon` — optional PNG/JPG launcher icon
- `mode` — `upload` or `code`
- `appName`, `packageName`, `version`
- `html`, `css`, `js` — required when `mode=code`

## How the cloud workflow works

`.github/workflows/build-apk.yml` supports two triggers:

- **`workflow_dispatch`** (used by the server) with string inputs `build_id`, `app_name`,
  `package_name` and `version`. Its `run-name` is `APK build-<build_id>`, which is how the
  backend finds its own run. It checks out `refs/heads/build-<build_id>`, compiles, verifies
  the signature with `apksigner` and publishes a Release tagged `build-<build_id>`.
- **`push`** to `main`/`master` (for your own repository): any change under `app/`, `gradle/`
  or the Gradle scripts builds the APK automatically. The `build-*` branches are excluded so a
  dispatch never races a duplicate build.

Job steps: `actions/checkout@v4` → `actions/setup-java@v4` (Temurin **17**) →
`android-actions/setup-android@v3` + `sdkmanager` (platform-tools, android-34, build-tools
34.0.0) → `gradle/actions/setup-gradle@v4` → ensure the Gradle wrapper → create the standard
debug keystore → `./gradlew assembleDebug --no-daemon --stacktrace` → collect & verify the APK
→ `actions/upload-artifact@v4` (`apk-<build_id>`) → `gh release create`.

## Building the APK yourself

The generated project bundles its own `BUILDING.md`. In short:

**Option 1 — Android Studio**

1. Download the project `.zip` from the success card and unzip it.
2. Open the folder in **Android Studio** (Hedgehog 2023.1.1 or newer).
3. `Build > Build App Bundle(s) / APK(s) > Build APK(s)`.
4. The installable APK lands in `app/build/outputs/apk/debug/app-debug.apk`.

**Option 2 — Command line (Gradle wrapper included)**

```bash
./gradlew assembleDebug               # Windows: gradlew.bat assembleDebug
```

**Option 3 — GitHub Actions (zero local setup)**

Push the unzipped project to a GitHub repo; the bundled
`.github/workflows/build-apk.yml` builds a debug APK and uploads it as the
**app-debug-apk** artifact (Actions → latest run → download).
