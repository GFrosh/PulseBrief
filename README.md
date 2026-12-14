# PulseBrief

**Local-first hybrid AI call co-pilot — Google BuildHybridAI 2026**

PulseBrief listens to a live sales or interview call, tracks your session goals as they are covered, surfaces the follow-up question you should ask next, and — before a single byte is sent to the cloud — masks every email, phone number, address and account ID **on-device with Gemini Nano**. When the call ends, only the sanitized transcript is escalated to Cloud Gemini for the brief, CRM fields and follow-up email.

The point is not "AI in a meeting". The point is **an architecture that proves where each token was processed**, and shows the receipt.

---

## Why this exists

Most AI note-takers are cloud-first: raw audio and raw transcripts leave the device, and you are asked to trust a privacy policy. PulseBrief inverts that:

| Stage | Engine | What leaves the browser |
|---|---|---|
| Live goal tracking | Gemini Nano 4 (on-device) | **Nothing** |
| Live follow-up nudges | Gemini Nano 4 (on-device) | **Nothing** |
| PII redaction | Regex first, then Gemini Nano 4, then regex again | **Nothing** |
| Post-call synthesis | Cloud Gemini 3.8 Flash | Only the **sanitized** transcript |

If Nano is missing, still downloading, or the machine is offline, the app degrades deliberately instead of crashing — the status pill changes, the routing log records the fallback, and the privacy gate still runs locally.

---

## Architecture

```text
                        ┌──────────────────────────── BROWSER TAB ────────────────────────────┐
                        │                                                                     │
  microphone            │   Web Speech API                     SimulatedCallStreamer          │
  ────────────►  LiveMicRecorder ──────┐                 ┌──── scripted discovery call ────┐  │
                                      ▼                 ▼                                  │
                              ┌────────────────────────────────┐                           │
                              │      Transcript buffer          │  rolling window, per turn │
                              └───────────────┬────────────────┘                           │
                                              │                                            │
                       ┌──────────────────────┴───────────────────────┐                    │
                       ▼                                              ▼                    │
        ┌─────────────────────────────┐                  ┌──────────────────────────┐      │
        │ OP 1 evaluateLiveGoals      │                  │ OP 2 followUpNudge       │      │
        │ PREFER_ON_DEVICE            │                  │ PREFER_ON_DEVICE         │      │
        │ → status + evidence quote   │                  │ → one sharp question     │      │
        └──────────────┬──────────────┘                  └────────────┬─────────────┘      │
                       │                                              │                    │
                       └───────────────┬──────────────────────────────┘                    │
                                       ▼                                                   │
                        ┌──────────────────────────────┐                                   │
                        │ Gemini Nano 4 (on-device)    │  Firebase AI Logic                │
                        │ InferenceMode.PREFER_ON_DEVICE│  GoogleAIBackend                 │
                        └──────────────┬───────────────┘                                   │
                                       │                                                   │
                          ── End call ─┤                                                   │
                                       ▼                                                   │
                        ┌──────────────────────────────┐                                   │
                        │ OP 3 redactPiiLocally        │  regex → ONLY_ON_DEVICE → regex   │
                        │ emails / phones / addresses  │  → [REDACTED_EMAIL] [REDACTED_ID] │
                        │ account IDs                  │  model only lists leftover items  │
                        │                              │  list ignored if text loses > 40% │
                        └──────────────┬───────────────┘                                   │
                                       │ sanitized transcript only                         │
                                       ▼                                                   │
                        ┌──────────────────────────────┐                                   │
                        │ OP 4 synthesizePostCallBrief │  ONLY_IN_CLOUD, gemini-3.8-flash  │
                        │ summary · CRM · email draft  │  Firestore write (offline-first)  │
                        └──────────────────────────────┘                                   │
                                                                                           │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

### How spoken audio reaches the screen

1. **Capture:** `TabAudioCapture` in `src/services/speechService.ts` asks you to share a browser tab and optionally opens the microphone. Web Audio creates separate temporary tracks for each input in memory. The audio meters show whether the tab and mic are producing sound.
2. **Recognize:** PulseBrief starts one `LiveMicRecorder` per track. Tab results are labeled **Guest** and mic results **You**, so speaker identity comes from the audio source instead of a volume guess. Interim results appear as partial lines; final results become transcript segments. The regular **Start live mic** button uses the device microphone directly.
3. **Update the co-pilot:** `useAudioCapture` owns capture and transcript events, while `useLiveAnalysis` stores final segments and schedules goal analysis and follow-up questions through `hybridAI.ts`.
4. **End the call:** the transcript is redacted locally, then the sanitized text can be sent for the post-call brief. Audio itself is not saved or sent by PulseBrief.

If the tab meter moves but no words appear, check that you selected **Share tab audio** and that your browser supports speech recognition from an audio track. PulseBrief reports when the browser cannot start recognition on the shared audio.

### The four-stage routing engine

1. **Live goal scoring** — every final transcript segment triggers a Nano pass that returns `{id, status, evidenceSnippet}` for goals that were just evidenced. Statuses only move forward.
2. **Follow-up nudges** — hedged language ("budgets are weird right now", "we kind of use spreadsheets") produces one specific question. The engine stays quiet on concrete answers and every other turn, because a co-pilot that interrupts constantly is worse than none.
3. **Privacy gate** — a **deterministic regex pass masks known PII first**. Gemini Nano then sees that already-masked text and is asked only to list personal details that are still readable, including spoken ones such as a phone number read out digit by digit. The app masks the exact items on that list that look like identifiers. It ignores the whole list if masking it would hide more than 40% of the transcript. A second regex pass always runs on whatever text remains. The privacy gate uses `ONLY_ON_DEVICE` even if the rest of the session is in cloud mode.
4. **Cloud synthesis** — the sanitized transcript goes to `gemini-3.8-flash` with `InferenceMode.ONLY_IN_CLOUD`. Result: five bullet summary, structured CRM fields, personalized follow-up email.

Each live analysis pass makes **two** model requests in parallel (goals and a follow-up nudge). Live prompts are regex-masked in the AI service before inference so raw PII is not sent even when live traffic uses the cloud.

Routing mode is user-selectable, which is how judges can watch the split live:

| Mode | Behavior |
|---|---|
| `AUTO_HYBRID` (default) | `PREFER_ON_DEVICE` when Nano is available, otherwise `ONLY_IN_CLOUD` |
| `FORCE_LOCAL` | `ONLY_ON_DEVICE` — proves the on-device path |
| `FORCE_CLOUD` | `ONLY_IN_CLOUD` — proves the escalation path |

### Backup engine

**Backup engine** (`DEMO_ENGINE` in code) is plain keyword-matching JavaScript, not a model. It runs the same four operations with the same UI when there is no Firebase config, `VITE_DEMO_ENGINE=true`, the SDK cannot start, the machine is offline and the cloud call cannot complete, or a model call fails or returns unusable JSON (including a quota or rate-limit error). Co-pilot nudges label that path **Backup engine**. Other labels you may see: **Local Nano** (on-device Gemini Nano), **Cloud Gemini** (forced or successful cloud call), and **Cloud fallback** (Nano missing or still downloading, so live work uses Cloud Gemini). The routing log prints the raw source names `LOCAL_NANO`, `CLOUD_GEMINI`, `CLOUD_FALLBACK`, and `DEMO_ENGINE`.

---

## Quick start

### Loading as a Chrome Side Panel Extension

Run `npm run build`, open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select the generated `dist/` folder. Click the PulseBrief extension icon to open the side panel beside a meeting tab. If Chrome blocks microphone access in the side panel, choose **Enable Extension Mic** once to open a full tab and grant permission, then return to the panel.

```bash
git clone <your-repo-url> pulsebrief
cd pulsebrief
npm install
cp .env.example .env      # optional — the app runs without it
npm run dev               # http://localhost:5173
```

**No Firebase project? No problem.** The app detects missing credentials and runs the backup engine with the same four operations, same telemetry, same UI. Every judge flow works offline. The status pill says `Demo Engine — simulated` so nobody is misled about what answered.

### Verify the build

```bash
npm run build      # tsc --noEmit && vite build
npm run preview    # http://localhost:4173
```

---

## Firebase setup (real hybrid inference)

1. Create a project at [console.firebase.google.com](https://console.firebase.google.com).
2. **Build → AI Logic** → get started. Firebase AI Logic must be enabled for the project before `firebase/ai` will answer.
3. **Project settings → Your apps → Web** → copy the config into `.env`:

```env
VITE_FIREBASE_API_KEY=...
VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project
VITE_FIREBASE_STORAGE_BUCKET=your-project.appspot.com
VITE_FIREBASE_MESSAGING_SENDER_ID=...
VITE_FIREBASE_APP_ID=...
VITE_RECAPTCHA_SITE_KEY=...
VITE_APPCHECK_DEBUG_TOKEN=...
```

4. **App Check** → register the web app with **reCAPTCHA Enterprise**, put the site key in `VITE_RECAPTCHA_SITE_KEY`.
5. For local development, create a **debug token** in App Check → Apps → ⋮ → *Manage debug tokens*, and put it in `VITE_APPCHECK_DEBUG_TOKEN`. It is injected onto `self.FIREBASE_APPCHECK_DEBUG_TOKEN` *before* `initializeAppCheck` runs.
6. **Authentication** → enable **Anonymous** (guests) and **Google** (optional sign in that keeps a guest's briefs).
7. **Firestore** → create a database. Suggested rules (owner-scoped; users can update and delete their own saved calls):

```js
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /sessions/{sessionId} {
      allow read:   if request.auth != null
                    && resource.data.ownerUid == request.auth.uid;
      allow create: if request.auth != null
                    && request.resource.data.ownerUid == request.auth.uid;
      allow update: if request.auth != null
                    && resource.data.ownerUid == request.auth.uid
                    && request.resource.data.ownerUid == request.auth.uid;
      allow delete: if request.auth != null
                    && resource.data.ownerUid == request.auth.uid;
    }
  }
}
```

Everything in `.env` is browser-visible by design — Firebase web config is public. Authorization is enforced by App Check + Security Rules, never by a hidden key.

### Free tier limit

On Firebase's free (Spark) plan, Gemini calls through AI Logic have a **low per-minute quota**. Check the current number in the Firebase console rather than treating any figure in this repo as a promise. Because each live analysis pass sends two requests, a short call can hit that cap quickly. When the API refuses the call, PulseBrief does not crash: the backup engine answers that step.

### Optional second project for AI calls

You can point AI calls at a second Firebase project (for example one with billing and credit) by setting the `VITE_AI_PRIMARY_*` values in `.env.example`. Hosting, sign-in and the database stay on the main project. The app tries the second project first. If it is missing, out of quota, switched off or expired, the same call is retried on the main project straight away, and if that also fails the backup engine answers. A failing project is skipped for a few minutes so the app does not keep waiting on it. Calls forced to run on the device (`FORCE_LOCAL`) never leave the device. The App Check site key for the second project must be created in that project.

### Enabling Gemini Nano in Chrome

On-device Gemini Nano is **desktop Chrome only**. Chrome's Prompt API docs currently list it for **desktop Chrome 148** (Windows 10/11, macOS 13+, Linux, and Chromebook Plus). Chrome for Android, iOS, and non-Plus ChromeOS are not supported.

Chrome asks for **at least 22 GB of free space** on the volume that holds your Chrome profile. If free space later falls **below 10 GB**, Chrome **removes the model**. You can confirm what is installed on `chrome://on-device-internals`.

```text
chrome://flags/#prompt-api-for-gemini-nano          → Enabled
chrome://flags/#optimization-guide-on-device-model  → Enabled BypassPerfRequirement
```

Do a **full Chrome restart** after changing flags (quit the browser completely, then open it again), then check availability:

```js
await LanguageModel.availability();   // "available" | "downloading" | "downloadable" | "unavailable"
```

If it returns `downloadable`, Chrome downloads the model on first use — the app shows `Nano downloading — Cloud fallback` and routes to cloud in the meantime.

Some laptops take **25 to 40 seconds per local call**. That is a real measurement on a slow machine, not a Chrome docs figure.

Every step has a time limit. An on-device live step (goal check or nudge) waits up to 3 minutes, the on-device privacy rewrite waits up to 1 minute, and the post-call brief waits up to 60 seconds. When a step runs out of time, or when a new live step arrives while two live on-device calls are already running, the backup engine answers that step. The routing log and the nudge cards say so (the log shows `DEMO_ENGINE`, or `CLOUD_FALLBACK` for the brief, and nudge cards read **Backup engine**), and the regex masking still runs.

#### Time limits

| Step | On-device | Cloud |
|---|---|---|
| Live (goal check or nudge) | 3 minutes | 30 seconds |
| Privacy rewrite | 1 minute | 20 seconds |
| Post-call brief | 60 seconds | 60 seconds |

The privacy rewrite always runs on the device and the brief always runs in the cloud, so the other value in each of those two rows is set in code but not used today. You can change the on-device limits for live steps and the privacy rewrite with `VITE_AI_LOCAL_LIVE_TIMEOUT_MS` and `VITE_AI_LOCAL_GATE_TIMEOUT_MS` (in milliseconds, see `.env.example`). Restart the dev server or rebuild after changing them.

---

## 90-second judge demo

1. Open the app. The top bar shows the live engine state and local / cloud call counts.
2. Click **▶ Simulate live call** (set **2.5x** for speed). A realistic logistics discovery call streams into the transcript, including hedged answers and real-looking PII.
3. Watch three things happen in parallel:
   - the left rail's goals flip `Pending → Partial → Covered` with the exact quote that proved them;
   - the right rail produces follow-up questions tagged `Local Nano · …ms · Answered on this device` when Nano answers (the `310ms` figure you may see in docs is an **expected range**, not a measurement of this laptop);
   - the routing log appends every inference call with its engine and latency.
4. Toggle **Force Local** / **Force Cloud** mid-call and watch the status pill and the routing log change engine.
5. Toggle Chrome DevTools → Network → **Offline**: the pill turns orange (`Local Nano active offline` when Nano is ready, otherwise `Offline Mode`).
6. Click **✨ End call & synthesize**. You see the two-step progress: local PII redaction → cloud synthesis. The brief opens with the goal outcomes, CRM JSON, email draft, sanitized transcript diff toggle, and the telemetry receipt.
7. Close the tab, go offline, or kill the network — the session is written to IndexedDB/localStorage and the receipt says `Queued offline in IndexedDB` / `Stored locally in this browser`.

On a slow laptop a local step can take much longer, and while local calls are still busy past their time limit, some live steps may show **Backup engine**, which is expected.

Latency tables in [`docs/offline-model-metrics.md`](./docs/offline-model-metrics.md) are **expected ranges for a mid-range reference machine**, not production telemetry. Real local calls on a slow laptop were measured at **25 to 40 seconds**.

Deep links for screenshots / verification:

```text
/?seed=1              seeds the full discovery transcript, runs one analysis pass
/?seed=1&brief=1      also runs redaction + synthesis and opens the brief
```

---

## Where the Firebase AI Logic code lives

`src/services/hybridAI.ts` preserves the public API as a barrel. Firebase AI Logic setup and model selection live in `src/services/ai/config.ts`; route decisions, timing, operation prompts, parsing, redaction, and fallback behavior are separated into focused modules under `src/services/ai/`.

```ts
import {
  GoogleAIBackend, InferenceMode, getAI, getGenerativeModel,
} from 'firebase/ai';

const ai = getAI(app, { backend: new GoogleAIBackend() });

// On-device preferred — falls back to cloud inside the SDK when Nano is absent
getGenerativeModel(ai, {
  mode: InferenceMode.PREFER_ON_DEVICE,
  inCloudParams: { model: 'gemini-3.5-flash-lite', generationConfig: { temperature: 0.2, responseMimeType: 'application/json' } },
});

// Hard local — used by FORCE_LOCAL and the privacy gate
getGenerativeModel(ai, { mode: InferenceMode.ONLY_ON_DEVICE, /* ... */ });

// Cloud only — post-call synthesis
getGenerativeModel(ai, {
  mode: InferenceMode.ONLY_IN_CLOUD,
  inCloudParams: { model: 'gemini-3.8-flash', generationConfig: { temperature: 0.3, responseMimeType: 'application/json' } },
});
```

Other integration points:

| Concern | File |
|---|---|
| App init, App Check + debug token, anonymous auth, IndexedDB-persisted Firestore | `src/config/firebase.ts` |
| Capability detection (`LanguageModel.availability()` / `capabilities()`) | `src/services/ai/capabilityRouter.ts` → `checkOnDeviceNanoStatus()` |
| Firestore CRUD + offline queue + localStorage fallback | `src/services/sessionStore.ts` |
| Web Speech API, shared-tab capture + scripted streamer | `src/services/speechService.ts` |

Every call is wrapped in `performance.now()` timing and mapped to telemetry, which is what the receipt renders. `mergeTelemetry` is the only writer.

---

## Privacy model, precisely

- **PulseBrief never records, stores or uploads audio.** Speech to text is done by the browser's own Web Speech API. For **Tab + Mic**, separate temporary audio tracks are passed directly to speech recognition; they are not played back or saved by PulseBrief. Chrome may use Google's speech service for recognition. Only the resulting text is used by the app, and it is masked before live or post-call cloud analysis.
- **PII masking is deterministic-first.** Regex masks emails, phones (9–15 digits), street addresses, SSNs and account IDs (`ACCT-88213`, `PO-12345`, …). The redaction model receives already regex-masked text, runs on-device, and only lists personal details that are still readable, including spoken ones. The app masks those items itself, ignores the list if it would hide more than 40% of the transcript, and then runs the regex pass again.
- **The cloud never sees the raw transcript.** Live prompts use deterministic redaction first, the final redaction model runs on-device only, and `synthesizePostCallBrief` accepts sanitized text. The raw text is available in memory during the active review and is omitted from both local history and Firestore.
- **Brief persistence is opt-in by configuration.** Without Firebase, sanitized sessions stay in `localStorage`; with Firebase, sanitized briefs go to owner-scoped Firestore documents with offline persistence enabled.
- **No secrets in the bundle.** Only `VITE_*` public config; nothing is hardcoded.

Known limits, stated honestly:

- Gemini Nano quality varies by Chrome build; the backup engine is intentionally more predictable than the real model.
- Web Speech API is Chrome/Edge only; Firefox and Safari fall back to the simulated call.
- The brief is only as good as the transcript — the prompt forbids inventing facts, but the local fallback synthesis is template-driven by design.
- `responseMimeType: application/json` is honoured by both models, but every parse is still guarded (`safeParseModelJson`) and falls back locally rather than crashing.

---

## Project structure

```text
pulsebrief/
├── .env.example                     # every VITE_* key, documented
├── .gitignore
├── LICENSE                          # Apache 2.0
├── index.html
├── package.json
├── tsconfig.json
├── vite.config.ts
└── src/
    ├── main.tsx
    ├── App.tsx                      # layout and component composition
    ├── App.module.css
    ├── types/session.ts             # goals, nudges, telemetry, brief contracts
    ├── styles/
    │   ├── variables.css            # design tokens + hybrid AI semantic colors
    │   └── global.css
    ├── config/firebase.ts
    ├── services/
    │   ├── hybridAI.ts              # public AI API barrel
    │   ├── ai/
    │   │   ├── config.ts            # model names, thresholds, Firebase model factories
    │   │   ├── capabilityRouter.ts  # Nano capability checks and adaptive routing
    │   │   ├── telemetry.ts         # inference timing, telemetry, in-flight call guard
    │   │   ├── modelRunner.ts       # timed Firebase model invocation and fallback dispatch
    │   │   ├── piiRedactor.ts       # regex masking and local-only PII review
    │   │   ├── prompts.ts           # model prompts for live and post-call operations
    │   │   ├── jsonParser.ts        # safe parsing and model-output validation
    │   │   ├── backupEngine.ts      # deterministic DEMO_ENGINE implementations
    │   │   ├── operations.ts        # exported AI operations and composition
    │   │   └── types.ts             # shared AI operation and routing types
    │   ├── speechService.ts         # mic/tab speech + simulated call streamer
    │   └── sessionStore.ts
    ├── hooks/
    │   ├── useAudioCapture.ts       # audio capture, speech lifecycle, seeded demo
    │   ├── useLiveAnalysis.ts       # transcript analysis, goals, nudges, telemetry
    │   └── usePostCallSynthesis.ts  # local redaction review, cloud or local save
    ├── data/demoScenario.ts         # logistics discovery + technical screen
    └── components/
        ├── TopBar/                  # engine pill, routing control, telemetry
        ├── GoalSidebar/             # scenario, progress, evidence quotes
        ├── LiveTranscript/          # capture controls + caption feed
        ├── CoPilotFeed/             # nudges + routing audit log
        ├── PostCallBriefModal/      # 2-step progress + brief
        └── TelemetryReceipt/        # local vs cloud proof
```

### Module map

AI service modules are grouped under `src/services/ai/`: `config.ts` configures Firebase AI Logic models and thresholds; `capabilityRouter.ts` checks Nano and selects routes; `telemetry.ts` measures inference and maintains telemetry; `modelRunner.ts` runs model calls with timeout/fallback handling; `piiRedactor.ts` performs deterministic and on-device redaction; `prompts.ts` defines model prompts; `jsonParser.ts` validates model JSON; `backupEngine.ts` provides deterministic fallbacks; `operations.ts` composes and exports the AI operations; and `types.ts` defines shared AI types. `src/services/hybridAI.ts` re-exports the public API.

The session hooks in `src/hooks/` are `useAudioCapture.ts` for capture and seeded demos, `useLiveAnalysis.ts` for transcript analysis and live telemetry, and `usePostCallSynthesis.ts` for the local review gate and cloud/local persistence flow.

Styling is **CSS Modules only** — no Tailwind, no CSS-in-JS, no component library. Tokens live in `src/styles/variables.css`; light and dark themes are a single `data-theme` attribute flip.

---

## Scripts

```bash
npm run dev        # Vite dev server on 0.0.0.0:5173
npm run build      # typecheck + production bundle
npm run preview    # serve the production build on 0.0.0.0:4173
npm run typecheck  # tsc --noEmit
```

## CI/CD and deploy

The site is hosted on Firebase Hosting (project `pulsebrief-cf45e`) at [https://pulsebrief-cf45e.firebaseapp.com](https://pulsebrief-cf45e.firebaseapp.com).

**How CI/CD works**

- **Pull requests to `master`** run `.github/workflows/ci.yml`: `npm ci`, `npm run typecheck`, `npm run build`. Nothing is deployed.
- **Pushes to `master`** (and the manual *Run workflow* button) run `.github/workflows/deploy.yml`. It checks that every required secret is set, builds with them, and deploys to the live channel. Only one deploy runs at a time.
- There are no preview channels for pull requests. Preview URLs use other domains that the sign in and App Check settings do not allow.
- The build always sets `VITE_APPCHECK_DEBUG_TOKEN` to an empty string, so a debug token can never end up in the public site.

**GitHub Actions secrets** (Settings → Secrets and variables → Actions → *Secrets*)

The seven build settings are stored as secrets, not variables:

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_STORAGE_BUCKET`
- `VITE_FIREBASE_MESSAGING_SENDER_ID`
- `VITE_FIREBASE_APP_ID`
- `VITE_RECAPTCHA_SITE_KEY`

Alongside them, the deploy step needs:

- `FIREBASE_SERVICE_ACCOUNT`

**Deploying by hand**

```bash
VITE_APPCHECK_DEBUG_TOKEN= npm run build   # blank debug token, so it is not bundled
firebase deploy --only hosting
```

Make sure the other `VITE_*` values are present in your environment or `.env` for the build.

## License

Apache 2.0 — see [LICENSE](./LICENSE).
