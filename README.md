# HTML2APK Converter

Turn an **HTML file**, a **ZIP web package**, or **pasted HTML/CSS/JS** into a downloadable
**Android APK (WebView wrapper)** — with a live, animated build pipeline.

> Real Android compilation needs the Android SDK (aapt2, d8, Gradle). That can't run inside a
> plain Node process, so this project ships a **simulated build worker**: it validates your
> content, generates a genuine, ready-to-open Android Gradle project with your web app inside
> `app/src/main/assets/`, and hands you both a project `.zip` and a mock `.apk`.

---

## Requirements

- **Node.js 18+** (tested on Node 24)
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
├── server.js            # Express backend + simulated build worker
├── package.json
├── public/
│   └── index.html       # Single-file front-end (Tailwind, dark/light mode)
├── uploads/             # Temporary upload staging (auto-cleared after each build)
└── builds/              # Generated artifacts, one folder per build id
    └── <build-id>/
        ├── android-project/          # The generated Gradle project
        ├── <app>-android-project.zip # Downloadable project archive
        └── <app>-mock.apk            # Downloadable mock APK artefact
```

## How the build pipeline works

The front-end POSTs the form to `/api/build`, receives a job id, and polls
`/api/build/:id/status` every ~550 ms while the server streams progress:

| Stage | What happens |
| --- | --- |
| 1. Validating files | Checks the package name / version and confirms an `index.html` entry point exists |
| 2. Generating AndroidManifest.xml | Writes the manifest, Gradle scripts and `gradle.properties` |
| 3. Packaging assets | Extracts the ZIP (or wraps pasted code) into `app/src/main/assets/` |
| 4. Compiling & signing APK | Generates `MainActivity.java` + resources, archives the project, emits the mock APK |
| 5. Finalizing | Reports artifact size and exposes download links |

## API

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET`  | `/api/health` | Liveness probe |
| `POST` | `/api/validate` | Pre-flight validation (no build) |
| `POST` | `/api/build` | Start a build job → `{ ok, id }` |
| `GET`  | `/api/build/:id/status` | Job progress, stages, logs and warnings |
| `GET`  | `/api/build/:id/download` | Download the generated Android project `.zip` |
| `GET`  | `/api/build/:id/apk` | Download the mock `.apk` |

`POST /api/build` accepts `multipart/form-data`:

- `files` — one or more `.html` / `.zip` / asset files
- `icon` — optional PNG/JPG launcher icon
- `mode` — `upload` or `code`
- `appName`, `packageName`, `version`
- `html`, `css`, `js` — required when `mode=code`

## Producing a real APK

1. Download the **Android project (.zip)** from the success card and unzip it.
2. Open the folder in **Android Studio**.
3. `Build > Build Bundle(s) / APK(s) > Build APK(s)`.
4. The installable APK lands in `app/build/outputs/apk/debug/`.
