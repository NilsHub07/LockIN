<p align="left"><img src="favicon.svg" width="60" height="60" alt="LockIN logo" /></p>

# LockIN

**Team PARALLAX** · *Studio1 Buildathon 2026*  
Nikita Naha (`nahanikita6@gmail.com`) · Niladri Seal (`niladri.seal1230@gmail.com`)  
**Live website:** [https://www.thelockin.in](https://www.thelockin.in)

LockIN is a calm study workspace and classroom platform for **Classes 5–12** (`56` subjects across `4` languages) that remembers *why* a student missed a concept—and recalls that exact reasoning across sessions and restarts until **2 consecutive correct reviews** confirm mastery.

---

## Where Geniffy Is Used

LockIN uses a **dual-layer Geniffy memory architecture** via the official [`geniffy`](https://pypi.org/project/geniffy/) Python SDK (`>=0.9.0`), keeping student records isolated while giving teachers privacy-safe class guidance:

1. **Private Student Spaces (`lockin-{student_id}`)** — [`geniffy_service.py`](geniffy_service.py)
   - `files.put("/lockin/state.json")` & `files.get("/lockin/state.json")` provide lossless cross-session recovery across restarts or fresh sessions ([`_hydrate_and_brief_geniffy`](study_api.py)).
   - `memories.add(..., external_id="lockin-mem-{questionId}", labels=...)` records missed questions (including student-written reasoning), direct study notes, and `2/2` mastery graduations (`sync_memory_entry`), and `sources.delete` removes forgotten memories permanently.
   - `briefing_full`, `context_full`, `ask`, `search_full`, `graph`, and `memory_health` power live study briefings, Quick Check hints, natural-language `Ask memory`, distilled lessons, and the interactive Concept & Memory Graph.
2. **Anonymized Classroom Pattern Spaces (`lockin-class-{class_id}`)** — [`geniffy_service.py`](geniffy_service.py) & [`classroom.py`](classroom.py)
   - `sync_classroom_patterns` writes **strictly aggregated topic counts** (zero student names, emails, or IDs) into a separate classroom Geniffy space (`/lockin/class-gaps.json` + class gap source) whenever a teacher views or queries class insights.
   - `ask_classroom_insights` lets teachers ask Geniffy for targeted remediation strategies and warm-ups grounded only in anonymized class trends.
3. **API & Frontend Entry Points:**
   - [`study_api.py`](study_api.py) — Student auth hydration, `/api/student/memories` (add/correct/forget), `/ask`, `/context`, `/graph`, `/export`, `/sync-geniffy`, and `2-streak` mastery retirement.
   - [`classroom.py`](classroom.py) — Teacher insights (`GET /api/teacher/classrooms/{class_id}/insights`) and privacy-safe Q&A (`POST /api/teacher/classrooms/{class_id}/insights/ask`).
   - [`progress_storage.py`](progress_storage.py) — Built-in `.env` loader (`_load_dotenv`) and SQLAlchemy storage models (`StudentAccount`, `LearningMemory`, `TeacherAccount`, `Classroom`, `ClassroomEnrollment`, `ClassroomActivity`, `ClassroomSubmission`).
   - [`app.js`](app.js) — Student circular focus ring, conversational human-tutor Check-In with voice mic (`Web Speech API`), `English` / `বাংলা` / `Banglish` switcher, fresh variant retries, 5-minute Before-the-Exam **Danger List**, pastel 3-column **Memory Board** (`Active traps` / `Almost there` / `Locked in`), interactive Concept & Memory Graph SVG, `Ask Geniffy`, and JSON snapshot export.
   - [`teacher.js`](teacher.js) — Teacher **Shared Syllabus & Chapter Notes** upload (`.pdf`, `.txt`, `.md`), anonymized **Top Thinking Mistakes** cards, **5-minute Warm-Up Plan**, Geniffy class Q&A, and 1-click remediation lesson/test drafting.
   - [`tutor_llm.py`](tutor_llm.py) — Live Gemini (`gemini-helium`) tutoring engine with **Google Search grounding** for fresh **15-question `Easy / Moderate / Hard` tests**, plus deterministic local fallbacks for variant MCQ retries, reasoning-trap diagnosis, Bengali/Banglish adaptation, syllabus test drafting, and class warm-up planning.
   - [`syllabus_topics.py`](syllabus_topics.py) & [`curriculum_data.py`](curriculum_data.py) — Full ordered chapter lists across all 56 subjects (Classes 5–12) with per-topic completion tracking and active focus selection.

---

## Run Locally

1. **Create and activate a virtual environment, then install dependencies:**

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

2. **Configure environment variables:**  
Copy `.env.example` to `.env` (never commit `.env` or real API keys) and paste your keys:

```powershell
Copy-Item .env.example .env
```

Or pass them in your PowerShell session:

```powershell
$env:GENIFFY_API_KEY = Read-Host "Paste Geniffy API key"
# Optional: use Neon/PostgreSQL instead of local SQLite (lockin.db)
$env:DATABASE_URL = Read-Host "Paste PostgreSQL connection string (optional)"
```

3. **Start the server:**

```powershell
.\.venv\Scripts\python.exe server.py --port 8000
```

Open `http://127.0.0.1:8000`. Use `--port 8003` if you prefer port `8003`.

---

## Geniffy MCP Integration

To connect your coding agent to Geniffy over MCP alongside this repository:

- Endpoint: `https://api.geniffy.com/mcp`
- In Antigravity: open `Additional Options (...)` → `MCP Servers` → add `geniffy` pointing to `https://api.geniffy.com/mcp` and complete sign-in.

---

## Tests

Run the automated test suite from the repository root (covers separate student/teacher auth, classroom workflows, cross-session Geniffy hydration recovery on simulated DB reset, graph/export APIs, anonymized classroom Geniffy privacy checks, and `.env` loading):

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

---

## Pre-Buildathon Work & Open-Source Disclosure

In accordance with Buildathon rules (*disclose any prior work; judges evaluate what was built during the event*):

- **Before the Buildathon:** No pre-existing LockIN codebase or proprietary templates existed prior to the event (`git` initial commit: `2026-12-17`).
- **Buildathon Round 1 Shortlist Work (`Dec 17–18, 2026`):** Initial vanilla frontend, separate PBKDF2 Student/Teacher accounts, Postgres/SQLite schema (`progress_storage.py`), curriculum catalog (`curriculum_data.py`), classroom workflows, and initial study loop.
- **Buildathon Finale Upgrade (`Dec 25–26, 2026`):** Upgraded to the official `geniffy` Python SDK (`geniffy_service.py`) with dual-layer student + anonymized classroom Geniffy spaces, `/lockin/state.json` lossless hydration, Fusion B vector logo (`favicon.svg`), full scroll-down editorial homepage with interactive Zero-G Recall Field canvas (`index.html`, `home.js`), circular SVG focus timer ring (`10 / 15 / 25 min`), human-tutor conversational Check-In with voice mic (`Web Speech API`), `English / বাংলা / Banglish` mode, fresh variant question retries (`tutor_llm.py`), 5-minute **Danger List**, pastel 3-column **Memory Board**, Concept & Memory Graph SVG, teacher shared PDF syllabus upload (`pypdf`), anonymized top thinking mistakes + 5-min warm-up plan, `.env.example`, and automated tests.
- **Open-Source Libraries & Assets Used:** `FastAPI`, `Uvicorn`, `SQLAlchemy`, `Psycopg`, `Pydantic`, `geniffy` SDK, `google-genai` (optional), `pypdf`, `python-multipart`, `Google Fonts` (`Nunito`, `Fraunces`, `Quicksand`), and Python standard library (`unittest`).
