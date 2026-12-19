# Courscedo

A local Node.js app for asking and testing questions about three Incedo courses inspired by Nitin Seth’s books. Express serves the browser interface and API. SQLite stores the course libraries and the legacy evaluation index. ONNX Runtime runs MiniLM and Qwen locally.

## Project layout

| Folder | Contents |
| --- | --- |
| `src/` | Express server, document ingestion, retrieval, and local model inference |
| `public/` | Browser pages and their JavaScript and CSS assets |
| `scripts/` | Command-line ingestion and evaluation tools |
| `tests/` | Node.js integration tests |
| `fixtures/` | Pilot documents, source manifest, and evaluation cases and rubrics |
| `data/` | Local database, reports, and logs |
| `docs/` | Project plan and development notes |
| `archive/python/` | Earlier Python pilot and its phase guides |

## Start on Windows

From the project root in PowerShell with Node.js 22.13 or newer installed, run:

```powershell
npm ci
npm start
```

The models use the local Hugging Face cache and download on first use if their files are missing. The two downloads together are about 1 GB. [Open the app](http://127.0.0.1:8001/)

## Hosted deployment

The backend Docker image runs the API and background chat worker together. Attach a persistent volume at `/data` for SQLite and the model cache, and use `/healthz` as the service health check. The Railway configuration uses one replica. Provision the first course owner using the account command below on the backend with the production volume mounted.

Import the GitHub repository into Vercel and set `COURSCEDO_BACKEND_URL` to the hosted backend HTTPS origin before deploying. The repository’s `vercel.ts` serves the website from `public` and rewrites `/v1/*` to the backend so authentication stays on the same browser origin. For a direct CLI deployment, `npm run stage:vercel -- https://your-backend.example.com` creates an equivalent static project at `data/vercel-site`.

## Learners and course owners

Both roles sign in with email and password. Learners can use **Chat** against published materials for their assigned courses. Owners can also manage drafts, run tests, and publish for their assigned courses.

Use [Create an account](http://127.0.0.1:8001/signup) to sign up as a learner with access to the three courses. Public signup always creates a learner. Provision course owners using the local account command below. Signup does not yet verify email ownership or provide self-service password recovery.

Use **New chat** to start a separate conversation. The sidebar shows your saved chats for the selected course. Once the app queues a question, the local server finishes the answer and saves its citations even if you close the browser tab. Leave the server running to keep processing. The **Dark mode** switch saves its setting in the browser.

On the first local startup with an empty account database, the server creates `owner@incedo.local` and `learner@incedo.local` with randomly generated passwords. Open `%LOCALAPPDATA%\IncedoCourseAssistant\sign-in.txt` on Windows to find the local starter credentials. The app stores salted password hashes in SQLite and signs users in with a server-side session cookie. Sign-out revokes that session.

To provision another account, run the account command below. List specific course IDs to limit access, or omit them to grant all three courses. The command prints the generated password once. Use `--replace` to change an existing account’s assignments and reset its password, which also ends its existing sessions.

```powershell
npm run account -- learner learner@example.com human-edge
npm run account -- owner owner@example.com data-paradox digital-age
```

### Update course materials

1. Sign in as a course owner, choose a course, and open **Knowledge Base → Draft**. Upload new files. A matching filename replaces its draft copy. To replace a file under a new name, remove the superseded copy from the draft. Use **Restore missing published files** to bring back removed files without re-uploading them.
2. Open **Document tests** and run up to ten questions against the full draft. Include questions for changed material and existing material. A release requires all cases to pass, plus at least one answered case with matching expected text and a verified citation. Review the citations to verify the source of the changes.
3. Return to **Draft** and select **Publish draft**. Learner chat then uses that tested revision. A draft change invalidates its previous test approval.

The bundled Markdown notes and JSONL passages seed each course’s first published version. Drafts and published versions are stored in the local SQLite library, and they survive a server restart. Earlier browser-only uploads remain in their original storage. To use them in the new workflow, upload them into a course draft.

### Course API

Sign in through `POST /v1/session` and send the returned session cookie on subsequent requests. Send `X-Course` on course requests and `X-Requested-With: IncedoCourseAssistant` on requests that use POST or DELETE. Draft tests accept a multipart `cases` field containing a JSON array. Each case requires `question` and `expected_status` and accepts optional `expected_text`. Publish with the tested `revision`. [API documentation](http://127.0.0.1:8001/docs)

## Reproduce the validation

Run from the project root. The reproducibility run uses Node.js 22.20.0, `npm ci`, and pinned MiniLM and Qwen model revisions.

```powershell
npm run validate
npm run demo
```

`validate` builds disposable pilot and final-evaluation indexes from their manifests, runs the integration tests and the real-model API evaluations, and writes `data/reports/capstone-*.json`. `demo` exercises cited answers from both guides, an unsupported question, an intentionally wrong test expectation, and a live source update in a disposable workspace. See the [capstone evidence and operator guide](docs/CAPSTONE.md).

To run individual checks against the configured pilot index:

```powershell
npm test
npm run evaluate -- --through-api --compare fixtures/evaluation/reference.json --check-targets --check-regressions
npm run evaluate -- --split held-out --through-api --check-targets
```

Evaluation reports are written to `data/reports/` by default. To rebuild or update the SQLite index from the source manifest, run `npm run ingest`. Use `-- --db PATH` to build a separate index. The app serves the API documentation at `/docs` and its OpenAPI specification at `/openapi.json`.

[Project plan](docs/PROJECT_PLAN.md) · [Development notes](docs/context.md) · [Python pilot archive](archive/python/README.md)
