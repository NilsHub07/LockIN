"""End-to-end tests for separate student/teacher accounts, study memory loop, classrooms, and insights."""

import asyncio
import json
import os
import re
import tempfile
import unittest
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import urlsplit


async def asgi_request(app, method, url, body=None, cookies=None):
    parts = urlsplit(url)
    content = json.dumps(body).encode("utf-8") if body is not None else b""
    headers = [(b"content-type", b"application/json")]
    if cookies:
        cookie_header = "; ".join(f"{k}={v}" for k, v in cookies.items()).encode("latin-1")
        headers.append((b"cookie", cookie_header))

    messages = []
    delivered = False

    async def receive():
        nonlocal delivered
        if not delivered:
            delivered = True
            return {"type": "http.request", "body": content, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": parts.path,
        "raw_path": parts.path.encode(),
        "query_string": parts.query.encode(),
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": ("127.0.0.1", 8000),
    }
    await app(scope, receive, send)
    start = next(m for m in messages if m["type"] == "http.response.start")
    raw_body = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    out_cookies = dict(cookies or {})
    for name, value in start.get("headers", []):
        if name.lower() == b"set-cookie":
            parsed = SimpleCookie()
            parsed.load(value.decode("latin-1"))
            for k, morsel in parsed.items():
                if morsel.value == "" or morsel["max-age"] == "0":
                    out_cookies.pop(k, None)
                else:
                    out_cookies[k] = morsel.value
    return start["status"], raw_body, out_cookies


class ClientSession:
    def __init__(self, app):
        self.app = app
        self.cookies = {}

    def call(self, method, url, body=None, expected=200):
        status, raw, next_cookies = asyncio.run(asgi_request(self.app, method, url, body, self.cookies))
        self.cookies = next_cookies
        assert status == expected, f"{method} {url} returned {status} (expected {expected}): {raw.decode(errors='replace')}"
        return json.loads(raw) if raw else None


class LockINBackendWorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.old_url = os.environ.get("DATABASE_URL")
        os.environ["DATABASE_URL"] = "sqlite:///" + (Path(cls.temp.name) / "test.db").as_posix()
        import backend
        from progress_storage import initialize_storage

        cls.app = backend.app
        initialize_storage()

    @classmethod
    def tearDownClass(cls):
        from progress_storage import engine
        engine.dispose()
        if cls.old_url is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = cls.old_url
        cls.temp.cleanup()

    def test_no_demo_data_and_all_pages_served(self):
        pages = [
            "/", "/index.html", "/study.html", "/student.html", "/teacher.html",
            "/api.js", "/app.js", "/classroom.js", "/teacher.js", "/home.js",
            "/styles.css", "/home.css", "/classroom.css", "/favicon.svg",
        ]
        forbidden = re.compile(r"Ms\. Sen|Aarav|demo-class|demo-teacher|Shared demo workspace|fictional", re.I)
        for path in pages:
            status, body, _ = asyncio.run(asgi_request(self.app, "GET", path))
            self.assertEqual(status, 200, path)
            self.assertTrue(body, path)
            text = body.decode("utf-8", errors="replace")
            self.assertIsNone(forbidden.search(text), f"Found demo text in {path}")

        curr_status, curr_raw, _ = asyncio.run(asgi_request(self.app, "GET", "/api/curriculum"))
        self.assertEqual(curr_status, 200)
        curriculum = json.loads(curr_raw)
        self.assertIn("Class 10", curriculum["levels"])
        self.assertIn("Bengali", curriculum["languages"])

    def test_separate_student_and_teacher_auth_study_loop_and_classroom(self):
        # Dual session in one browser/client remains cleanly isolated by role cookies
        browser = ClientSession(self.app)
        teacher_other = ClientSession(self.app)
        student_other = ClientSession(self.app)

        # Unauthenticated requests rejected
        browser.call("GET", "/api/student/workspace", expected=401)
        browser.call("GET", "/api/teacher/profile", expected=401)

        # Register student
        ws = browser.call("POST", "/api/student/auth/register", {
            "name": "Student One",
            "email": "student1@example.com",
            "password": "password123",
            "level": "Class 10",
            "subjects": ["Mathematics", "Science"],
            "subject": "Mathematics",
            "language": "English",
            "goal": 30,
        }, expected=201)
        self.assertEqual(ws["profile"]["name"], "Student One")
        self.assertEqual(ws["lesson"]["subject"], "Mathematics")

        # Student cookie alone cannot access teacher API
        browser.call("GET", "/api/teacher/profile", expected=401)

        # Duplicate email rejected
        student_other.call("POST", "/api/student/auth/register", {
            "name": "Dup Student",
            "email": "student1@example.com",
            "password": "password123",
        }, expected=409)

        # Register teacher in the same dual-cookie client
        t_res = browser.call("POST", "/api/teacher/auth/register", {
            "name": "Instructor Alpha",
            "email": "teacher1@example.com",
            "password": "password123",
            "subjectFocus": "Mathematics",
            "preferredLanguage": "English",
        }, expected=201)
        self.assertEqual(t_res["teacher"]["name"], "Instructor Alpha")
        self.assertEqual(t_res["classrooms"], [])

        # Teacher-only client cannot access student workspace
        teacher_other.call("POST", "/api/teacher/auth/register", {
            "name": "Instructor Beta",
            "email": "teacher2@example.com",
            "password": "password123",
        }, expected=201)
        teacher_other.call("GET", "/api/student/workspace", expected=401)

        # Focus session persistence + completion
        browser.call("PUT", "/api/student/focus-draft", {
            "level": "Class 10", "subject": "Mathematics", "dateKey": "2026-12-18",
            "secondsLeft": 600, "durationSeconds": 900,
        })
        ws = browser.call("POST", "/api/student/focus-complete", {
            "dateKey": "2026-12-18", "elapsedSeconds": 900, "completed": True,
        })
        self.assertEqual(ws["profile"]["totalMinutes"], 15)
        self.assertIsNone(ws["profile"]["focusDraft"])

        # Study Quick Check & Memory Loop
        q = ws["lesson"]["questions"][0]
        wrong_idx = (q["answer"] + 1) % len(q["options"])

        # Wrong without reasoning rejected (never guesses)
        browser.call("POST", "/api/student/check-answer", {
            "questionId": q["id"], "level": "Class 10", "subject": "Mathematics",
            "topic": q["topic"], "prompt": q["prompt"], "options": q["options"],
            "correctIndex": q["answer"], "selectedIndex": wrong_idx,
            "explain": q["explain"], "reasoning": "",
        }, expected=422)

        # Wrong with reasoning saves active memory
        res = browser.call("POST", "/api/student/check-answer", {
            "questionId": q["id"], "level": "Class 10", "subject": "Mathematics",
            "topic": q["topic"], "prompt": q["prompt"], "options": q["options"],
            "correctIndex": q["answer"], "selectedIndex": wrong_idx,
            "explain": q["explain"], "reasoning": "Mixed up the signs.",
        })
        self.assertFalse(res["correct"])
        self.assertEqual(len(res["memories"]["active"]), 1)
        mem_id = res["memories"]["active"][0]["id"]

        # Correct memory reasoning note
        upd = browser.call("PUT", f"/api/student/memories/{mem_id}", {"reasoning": "Forgot negative product rule."})
        self.assertEqual(upd["memories"]["active"][0]["reasoning"], "Forgot negative product rule.")

        # 1st correct review -> still active, streak=1
        rev1 = browser.call("POST", "/api/student/check-answer", {
            "questionId": q["id"], "level": "Class 10", "subject": "Mathematics",
            "topic": q["topic"], "prompt": q["prompt"], "options": q["options"],
            "correctIndex": q["answer"], "selectedIndex": q["answer"],
            "explain": q["explain"], "reasoning": "",
        })
        self.assertTrue(rev1["correct"])
        self.assertFalse(rev1["mastery"]["mastered"])
        self.assertEqual(len(rev1["memories"]["active"]), 1)

        # 2nd correct review -> resolved to mastered!
        rev2 = browser.call("POST", "/api/student/check-answer", {
            "questionId": q["id"], "level": "Class 10", "subject": "Mathematics",
            "topic": q["topic"], "prompt": q["prompt"], "options": q["options"],
            "correctIndex": q["answer"], "selectedIndex": q["answer"],
            "explain": q["explain"], "reasoning": "",
        })
        self.assertTrue(rev2["mastery"]["mastered"])
        self.assertEqual(len(rev2["memories"]["active"]), 0)
        self.assertEqual(len(rev2["memories"]["mastered"]), 1)

        # Later mistake returns mastered concept to active review
        relapse = browser.call("POST", "/api/student/check-answer", {
            "questionId": q["id"], "level": "Class 10", "subject": "Mathematics",
            "topic": q["topic"], "prompt": q["prompt"], "options": q["options"],
            "correctIndex": q["answer"], "selectedIndex": wrong_idx,
            "explain": q["explain"], "reasoning": "Slipped on sign again.",
        })
        self.assertEqual(len(relapse["memories"]["active"]), 1)
        self.assertEqual(len(relapse["memories"]["mastered"]), 0)

        # Record completed check summary
        browser.call("POST", "/api/student/checks", {
            "date": "2026-12-18", "level": "Class 10", "subject": "Mathematics",
            "kind": "topic", "correct": 2, "total": 3,
        })

        # Custom lesson save
        ws = browser.call("PUT", "/api/student/custom-lesson", {
            "level": "Class 10",
            "subject": "Robotics",
            "title": "Sensors",
            "notes": ["Ultrasonic sensors measure distance."],
            "questions": [
                ["Q1", "Sound", "Light", "Heat", "Uses ultrasonic waves."],
                ["Q2", "Distance", "Mass", "Color", "Measures distance."],
                ["Q3", "Echo", "Paint", "Magnet", "Reads echo timing."],
            ],
        })
        self.assertIn("Class 10|Robotics", ws["profile"]["customLessons"])

        # Teacher creates classroom with join code
        classroom = browser.call("POST", "/api/teacher/classrooms", {
            "name": "Grade 10 Math Section A",
            "level": "Class 10",
            "subject": "Mathematics",
        }, expected=201)
        cid = classroom["id"]
        join_code = classroom["joinCode"]
        self.assertEqual(len(join_code), 6)

        # Non-enrolled student cannot access classroom
        browser.call("GET", f"/api/student/classrooms/{cid}", expected=403)
        browser.call("POST", "/api/student/classrooms/join", {"joinCode": "ZZZZZZ"}, expected=404)

        # Student joins using join code
        browser.call("POST", "/api/student/classrooms/join", {"joinCode": join_code.lower()}, expected=201)

        # Other teacher cannot view or publish to this classroom
        teacher_other.call("GET", f"/api/teacher/classrooms/{cid}", expected=403)

        # Teacher publishes lesson, assignment, and test (even with points=0 passed in payload!)
        browser.call("POST", f"/api/teacher/classrooms/{cid}/activities", {
            "kind": "lesson",
            "title": "Factoring Guide",
            "instructions": "Read before the check.",
            "notes": ["Check factor signs carefully."],
        }, expected=201)
        assignment = browser.call("POST", f"/api/teacher/classrooms/{cid}/activities", {
            "kind": "assignment",
            "title": "Show your factoring steps",
            "instructions": "Factor x^2 + 7x + 10 step by step.",
            "points": 5,
        }, expected=201)
        test_act = browser.call("POST", f"/api/teacher/classrooms/{cid}/activities", {
            "kind": "test",
            "title": "Factoring Checkpoint",
            "instructions": "",
            "points": 0,
            "questions": [
                {"prompt": "Factor x^2 + 5x + 6", "options": ["(x+2)(x+3)", "(x-2)(x-3)", "(x+1)(x+6)"], "correct": 0, "explain": "2+3=5 and 2*3=6."},
            ],
        }, expected=201)
        self.assertEqual(test_act["points"], 1)

        # Before submission, student view hides test correct answers
        s_view = browser.call("GET", f"/api/student/classrooms/{cid}")
        test_for_student = next(a for a in s_view["activities"] if a["id"] == test_act["id"])
        self.assertNotIn("correct", test_for_student["questions"][0])
        self.assertEqual(s_view["student"]["minutes"], 15)
        self.assertEqual(s_view["student"]["checks"], 1)

        # Student submits assignment and test
        browser.call(
            "POST",
            f"/api/student/classrooms/{cid}/activities/{assignment['id']}/submissions",
            {"response": "(x + 2)(x + 5)"},
            expected=201,
        )
        browser.call(
            "POST",
            f"/api/student/classrooms/{cid}/activities/{assignment['id']}/submissions",
            {"response": "Duplicate"},
            expected=409,
        )
        test_sub = browser.call(
            "POST",
            f"/api/student/classrooms/{cid}/activities/{test_act['id']}/submissions",
            {"answers": [0]},
            expected=201,
        )
        self.assertEqual(test_sub["score"], 1.0)

        # Teacher grades assignment
        student_id = ws["profile"]["id"]
        graded = browser.call(
            "PUT",
            f"/api/teacher/classrooms/{cid}/activities/{assignment['id']}/submissions/{student_id}",
            {"score": 5, "feedback": "Well explained!"},
        )
        self.assertEqual(graded["score"], 5.0)
        self.assertEqual(graded["feedback"], "Well explained!")

        # Teacher insights aggregate real anonymized gaps without student names
        insights = browser.call("GET", f"/api/teacher/classrooms/{cid}/insights")
        self.assertEqual(insights["classSize"], 1)
        self.assertEqual(insights["suggestedReview"]["count"], 1)
        self.assertEqual(insights["suggestedReview"]["topic"], q["topic"])
        self.assertNotIn("Student One", json.dumps(insights))

        # Forget memory & verify cleared in insights too
        browser.call("DELETE", f"/api/student/memories/{mem_id}")
        insights_after = browser.call("GET", f"/api/teacher/classrooms/{cid}/insights")
        self.assertIsNone(insights_after["suggestedReview"])

        # Student leaves classroom -> access denied afterwards
        browser.call("DELETE", f"/api/student/classrooms/{cid}/leave")
        browser.call("GET", f"/api/student/classrooms/{cid}", expected=403)

    def test_geniffy_cross_session_hydration_graph_and_anonymized_classroom(self):
        from unittest.mock import patch
        from sqlalchemy.orm import Session
        import geniffy_service
        from progress_storage import LearningMemory, engine

        class _FakeObj:
            def __init__(self, **kw):
                self.__dict__.update(kw)

        class _FakeFiles:
            def __init__(self, store):
                self._store = store

            def put(self, path, text, **kw):
                self._store[path] = text
                return _FakeObj(path=path, text=text)

            def get(self, path):
                if path not in self._store:
                    raise geniffy_service.NotFoundError("not found")
                return _FakeObj(path=path, text=self._store[path])

        class _FakeMemories:
            def __init__(self, entries):
                self._entries = entries

            def add(self, text=None, **kw):
                ext = kw.get("external_id") or f"src-{len(self._entries) + 1}"
                self._entries[ext] = {"id": ext, "text": text or "", "title": kw.get("title", ""), "labels": kw.get("labels", {})}
                return _FakeObj(id=ext)

            def list(self, limit=12):
                items = [
                    _FakeObj(id=v["id"], text=v["text"], kind="fact", status="active", said_at="2026-12-26T00:00:00Z", source=_FakeObj(title=v["title"]))
                    for v in list(self._entries.values())[:limit]
                ]
                return _FakeObj(memories=items, total=len(self._entries))

        class _FakeSources:
            def __init__(self, entries):
                self._entries = entries

            def delete(self, external_id=None):
                if external_id not in self._entries:
                    raise geniffy_service.NotFoundError("missing source")
                del self._entries[external_id]

            def text(self, external_id=None):
                if external_id not in self._entries:
                    raise geniffy_service.NotFoundError("missing source")
                return self._entries[external_id]["text"]

            def list(self, limit=10):
                items = [_FakeObj(id=v["id"], title=v["title"], status="ready", facts=1) for v in list(self._entries.values())[:limit]]
                return _FakeObj(sources=items, total=len(self._entries))

        class _FakeSpace:
            def __init__(self, space_id, state):
                self.space_id = space_id
                self._state = state
                self.files = _FakeFiles(state["files"])
                self.memories = _FakeMemories(state["sources"])
                self.sources = _FakeSources(state["sources"])

            def set_person(self, name, about=""):
                self._state["person"] = {"name": name, "about": about}

            def briefing_full(self, cue="", budget_chars=1800):
                lines = [v["text"] for v in self._state["sources"].values()]
                return {
                    "briefing": " | ".join(lines[:3]) or f"Ready for {cue}",
                    "lessons": [{"id": "l1", "lesson": "Verify signs before choosing factors", "when": "Algebra checks", "why": "Avoids sign inversion"}],
                    "episodes": [{"id": "e1", "summary": "Captured factoring note"}],
                }

            def ask(self, query):
                mems = [
                    _FakeObj(id=v["id"], text=v["text"], kind="fact", said_at="2026-12-26T00:00:00Z", source=_FakeObj(title=v["title"]))
                    for v in self._state["sources"].values()
                ]
                answer = mems[0].text if mems else "Nothing saved yet."
                return _FakeObj(question=query, answer=answer, message=None, why="grounded", memories=mems[:3])

            def search_full(self, query, limit=6):
                return {"memories": self.ask(query).memories[:limit], "saved": []}

            def context_full(self, question, limit=4, with_sources=True):
                texts = [v["text"] for v in self._state["sources"].values()]
                return {
                    "context": texts[0] if texts else "",
                    "memories": [{"id": "m1", "text": texts[0], "said_at": "2026-12-26T00:00:00Z"}] if texts else [],
                }

            def graph(self):
                return {
                    "nodes": [{"id": "n1", "name": "Algebra", "type": "concept"}],
                    "edges": [],
                    "typing": False,
                }

            def memory_health(self):
                return {"health": 0.92}

        class _FakeGeniffyRoot:
            def __init__(self):
                self.spaces_data = {}

            def space(self, space_id):
                state = self.spaces_data.setdefault(space_id, {"files": {}, "sources": {}, "person": None})
                return _FakeSpace(space_id, state)

        fake_root = _FakeGeniffyRoot()
        student_session = ClientSession(self.app)
        teacher_session = ClientSession(self.app)

        with patch.object(geniffy_service, "_client", return_value=fake_root):
            ws = student_session.call("POST", "/api/student/auth/register", {
                "name": "Student Two",
                "email": "student-geniffy@example.com",
                "password": "password123",
                "level": "Class 10",
                "subjects": ["Mathematics"],
                "subject": "Mathematics",
                "language": "English",
                "goal": 30,
            }, expected=201)
            sid = ws["profile"]["id"]
            self.assertTrue(ws["storage"]["geniffy"]["enabled"])

            # Add custom study memory -> saved in DB and Geniffy space
            added = student_session.call("POST", "/api/student/memories", {
                "level": "Class 10",
                "subject": "Mathematics",
                "topic": "Discriminant sign rule",
                "note": "Remember b^2 - 4ac uses minus when c is positive.",
            }, expected=201)
            self.assertEqual(added["memory"]["topic"], "Discriminant sign rule")
            self.assertIn("/lockin/state.json", fake_root.spaces_data[f"lockin-{sid}"]["files"])

            # Ask Geniffy + Context recall + Concept Graph + Export snapshot
            ask_res = student_session.call("POST", "/api/student/memories/ask", {"query": "discriminant"})
            self.assertEqual(ask_res["mode"], "geniffy")
            self.assertTrue(ask_res["citations"])

            ctx_res = student_session.call("POST", "/api/student/memories/context", {
                "subject": "Mathematics",
                "topic": "Discriminant sign rule",
                "prompt": "Find nature of roots",
            })
            self.assertTrue(ctx_res["found"])

            graph_res = student_session.call("GET", "/api/student/memories/graph")
            self.assertEqual(graph_res["memoryHealth"]["health"], 0.92)
            self.assertTrue(any(n["label"] == "Discriminant sign rule" for n in graph_res["conceptNodes"]))

            export_res = student_session.call("GET", "/api/student/memories/export")
            self.assertEqual(export_res["geniffySpaceId"], f"lockin-{sid}")

            # Simulate DB wipe / app restart -> workspace must re-hydrate memory from Geniffy /lockin/state.json
            with Session(engine) as db:
                db.query(LearningMemory).filter_by(student_id=sid).delete()
                db.commit()
            rehydrated = student_session.call("GET", "/api/student/workspace")
            self.assertEqual(len(rehydrated["memories"]["active"]), 1)
            self.assertEqual(rehydrated["memories"]["active"][0]["topic"], "Discriminant sign rule")
            self.assertTrue(rehydrated["storage"]["geniffy"]["lessons"])

            # Teacher creates classroom -> student joins -> anonymized class Geniffy space stays PII-free
            teacher_session.call("POST", "/api/teacher/auth/register", {
                "name": "Teacher Two",
                "email": "teacher-geniffy@example.com",
                "password": "password123",
                "subjectFocus": "Mathematics",
                "preferredLanguage": "English",
            }, expected=201)
            classroom = teacher_session.call("POST", "/api/teacher/classrooms", {
                "name": "Class 10 Geniffy Cohort",
                "level": "Class 10",
                "subject": "Mathematics",
            }, expected=201)
            cid = classroom["id"]
            student_session.call("POST", "/api/student/classrooms/join", {"joinCode": classroom["joinCode"]}, expected=201)

            insights = teacher_session.call("GET", f"/api/teacher/classrooms/{cid}/insights")
            self.assertEqual(insights["suggestedReview"]["topic"], "Discriminant sign rule")
            self.assertTrue(insights["geniffy"]["synced"])
            self.assertTrue(insights["geniffy"]["zeroPii"])

            teacher_ask = teacher_session.call("POST", f"/api/teacher/classrooms/{cid}/insights/ask", {
                "query": "What warm-up helps today?",
            })
            self.assertEqual(teacher_ask["mode"], "geniffy")
            class_space_dump = json.dumps(fake_root.spaces_data[f"lockin-class-{cid}"])
            self.assertNotIn("Student Two", class_space_dump)
            self.assertNotIn("student-geniffy@example.com", class_space_dump)
            self.assertIn("Discriminant sign rule", class_space_dump)

    def test_dotenv_loader_and_local_fallbacks(self):
        from progress_storage import _load_dotenv

        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text('LOCKIN_SAMPLE_A="hello"\n# comment\nLOCKIN_SAMPLE_B=world\n', encoding="utf-8")
            os.environ["LOCKIN_SAMPLE_B"] = "already-set"
            os.environ.pop("LOCKIN_SAMPLE_A", None)
            try:
                _load_dotenv(env_file)
                self.assertEqual(os.environ.get("LOCKIN_SAMPLE_A"), "hello")
                self.assertEqual(os.environ.get("LOCKIN_SAMPLE_B"), "already-set")
            finally:
                os.environ.pop("LOCKIN_SAMPLE_A", None)
                os.environ.pop("LOCKIN_SAMPLE_B", None)

        # Verify local fallbacks when Geniffy is unconfigured
        from unittest.mock import patch
        import geniffy_service
        student_local = ClientSession(self.app)
        teacher_local = ClientSession(self.app)
        with patch.object(geniffy_service, "_client", side_effect=geniffy_service.AuthenticationError("unconfigured")):
            student_local.call("POST", "/api/student/auth/register", {
                "name": "Student Local",
                "email": "student-local@example.com",
                "password": "password123",
                "level": "Class 10",
                "subjects": ["Mathematics"],
                "subject": "Mathematics",
                "language": "English",
                "goal": 20,
            }, expected=201)
            student_local.call("POST", "/api/student/memories", {
                "level": "Class 10",
                "subject": "Mathematics",
                "topic": "Linear Equations",
                "note": "Keep signs flipped when transposing across =",
            }, expected=201)
            local_ask = student_local.call("POST", "/api/student/memories/ask", {"query": "Linear"})
            self.assertEqual(local_ask["mode"], "local")
            self.assertTrue(local_ask["matches"])
            missing_ask = student_local.call("POST", "/api/student/memories/ask", {"query": "What am I still missing?"})
            self.assertEqual(missing_ask["mode"], "local")
            self.assertTrue(any("Linear Equations" in m["text"] for m in missing_ask["matches"]))
            local_graph = student_local.call("GET", "/api/student/memories/graph")
            self.assertFalse(local_graph["enabled"])
            self.assertTrue(any(n["label"] == "Linear Equations" for n in local_graph["conceptNodes"]))

            teacher_local.call("POST", "/api/teacher/auth/register", {
                "name": "Teacher Local",
                "email": "teacher-local@example.com",
                "password": "password123",
            }, expected=201)
            cls_local = teacher_local.call("POST", "/api/teacher/classrooms", {
                "name": "Local Fallback Class",
                "level": "Class 10",
                "subject": "Mathematics",
            }, expected=201)
            student_local.call("POST", "/api/student/classrooms/join", {"joinCode": cls_local["joinCode"]}, expected=201)
            ins_ask = teacher_local.call("POST", f"/api/teacher/classrooms/{cls_local['id']}/insights/ask", {"query": "Linear"})
            self.assertEqual(ins_ask["mode"], "local")
            self.assertIn("Linear Equations", json.dumps(ins_ask))
            self.assertNotIn("Student Local", json.dumps(ins_ask))

    def test_variants_tutor_reply_bengali_danger_list_syllabus_and_traps(self):
        from io import BytesIO
        import httpx2
        from progress_storage import ClassroomSyllabus, engine
        from sqlalchemy.orm import Session

        s = ClientSession(self.app)
        t = ClientSession(self.app)

        s.call("POST", "/api/student/auth/register", {
            "name": "Tutor Tester",
            "email": "tutor-test@example.com",
            "password": "password123",
            "level": "Class 10",
            "subjects": ["Mathematics"],
            "subject": "Mathematics",
            "language": "Bengali",
            "goal": 20,
        }, expected=201)

        # 1. Wrong answer with actual reasoning in Bengali + Banglish
        checked = s.call("POST", "/api/student/check-answer", {
            "questionId": "factor-signs",
            "level": "Class 10",
            "subject": "Mathematics",
            "topic": "Quadratic equations",
            "prompt": "Which pair of numbers factors x² + x − 6?",
            "options": ["−2 and 3", "2 and 3", "−2 and −3"],
            "correctIndex": 0,
            "selectedIndex": 1,
            "explain": "−2 × 3 = −6 and −2 + 3 = 1.",
            "reasoning": "I checked the sum and ignored the negative sign",
            "languageMode": "Bengali",
        })
        self.assertFalse(checked["correct"])
        self.assertIn("tutorReply", checked)
        self.assertEqual(checked["tutorReply"]["languageMode"], "Bengali")
        self.assertTrue(checked["tutorReply"]["diagnosedTrap"])
        self.assertIn("I checked the sum", checked["tutorReply"]["reply"])

        # 2. Fresh variant MCQ never repeats exact prompt
        variant = s.call("POST", "/api/student/check-variant", {
            "questionId": "factor-signs",
            "level": "Class 10",
            "subject": "Mathematics",
            "topic": "Quadratic equations",
            "prompt": "Which pair of numbers factors x² + x − 6?",
            "options": ["−2 and 3", "2 and 3", "−2 and −3"],
            "correctIndex": 0,
            "explain": "−2 × 3 = −6 and −2 + 3 = 1.",
            "diagnosedTrap": checked["tutorReply"]["diagnosedTrap"],
            "languageMode": "Banglish",
        })
        self.assertTrue(variant["question"]["isVariant"])
        self.assertNotEqual(variant["question"]["prompt"], "Which pair of numbers factors x² + x − 6?")
        self.assertEqual(len(variant["question"]["options"]), 3)

        # 3. Localize questions in Banglish
        loc = s.call("POST", "/api/student/localize-questions", {
            "questions": [{"id": "factor-signs", "prompt": "Which pair of numbers factors x² + x − 6?", "explain": "Check signs."}],
            "languageMode": "Banglish",
        })
        self.assertEqual(loc["languageMode"], "Banglish")
        self.assertIn("factor", loc["questions"][0]["prompt"].lower())

        # 4. Danger List includes 0/2 active trap
        danger = s.call("GET", "/api/student/danger-list")
        self.assertEqual(danger["estimatedMinutes"], 5)
        self.assertEqual(len(danger["activeTraps"]), 1)

        # Answer right once -> moves to 1/2 almost there
        s.call("POST", "/api/student/check-answer", {
            "questionId": "factor-signs",
            "level": "Class 10",
            "subject": "Mathematics",
            "topic": "Quadratic equations",
            "prompt": "Which pair of numbers factors x² + x − 6?",
            "options": ["−2 and 3", "2 and 3", "−2 and −3"],
            "correctIndex": 0,
            "selectedIndex": 0,
            "explain": "−2 × 3 = −6 and −2 + 3 = 1.",
            "reasoning": "Checked both product and sum signs",
            "languageMode": "English",
        })
        danger2 = s.call("GET", "/api/student/danger-list")
        self.assertEqual(len(danger2["almostThere"]), 1)

        # 5. Teacher syllabus upload (text notes) + test drafting + anonymized thinking mistakes + warm-up plan
        t.call("POST", "/api/teacher/auth/register", {
            "name": "Syllabus Educator",
            "email": "syl-teacher@example.com",
            "password": "password123",
            "subjectFocus": "Mathematics",
            "preferredLanguage": "English",
        }, expected=201)
        cls_obj = t.call("POST", "/api/teacher/classrooms", {
            "name": "Class 10 Syllabus Cohort",
            "level": "Class 10",
            "subject": "Mathematics",
        }, expected=201)
        cid = cls_obj["id"]
        s.call("POST", "/api/student/classrooms/join", {"joinCode": cls_obj["joinCode"]}, expected=201)

        # Seed a syllabus entry directly via DB (plus test list / generate-test / insights / delete APIs)
        with Session(engine) as db:
            syl = ClassroomSyllabus(
                classroom_id=cid,
                title="Chapter 4 Quadratics",
                filename="quadratics.txt",
                content_text=(
                    "For x^2 + bx + c = 0, pick factor pairs that multiply to c and add to b. "
                    "When c is negative, the two chosen integers always have opposite signs. "
                    "If a product of brackets equals zero, set each bracket equal to zero separately."
                ),
                summary="Factor pairs, negative constants, and zero-product rule.",
            )
            db.add(syl)
            db.commit()
            db.refresh(syl)
            syl_id = syl.id

        listed = t.call("GET", f"/api/teacher/classrooms/{cid}/syllabus")
        self.assertEqual(len(listed), 1)
        draft_test = t.call("POST", f"/api/teacher/classrooms/{cid}/syllabus/{syl_id}/generate-test", {})
        self.assertTrue(len(draft_test["questions"]) >= 1)

        insights = t.call("GET", f"/api/teacher/classrooms/{cid}/insights")
        self.assertTrue(insights["thinkingMistakes"])
        self.assertTrue(insights["warmupPlan"]["steps"])
        dump = json.dumps(insights)
        self.assertNotIn("Tutor Tester", dump)
        self.assertNotIn("I checked the sum", dump)  # ZERO raw student quotes leaked!

        t.call("DELETE", f"/api/teacher/classrooms/{cid}/syllabus/{syl_id}")
        self.assertEqual(t.call("GET", f"/api/teacher/classrooms/{cid}/syllabus"), [])

    def test_all_56_subject_syllabi_progress_and_15q_google_test(self):
        from unittest.mock import patch
        from curriculum_data import subjects_by_level, topics_for
        import tutor_llm

        all_subjects = sorted({subj for items in subjects_by_level().values() for subj in items})
        self.assertEqual(len(all_subjects), 56)
        for subj in all_subjects:
            topics = topics_for("Class 10", subj)
            self.assertGreaterEqual(len(topics), 6, f"Expected full syllabus for {subj}, got {len(topics)}")

        s = ClientSession(self.app)
        ws = s.call("POST", "/api/student/auth/register", {
            "name": "Syllabus Student",
            "email": "full-syllabus@example.com",
            "password": "password123",
            "level": "Class 10",
            "subjects": ["Bengali", "Design", "Geography", "Mathematics"],
            "subject": "Bengali",
            "language": "English",
            "goal": 30,
        }, expected=201)
        overview_subjects = [item["subject"] for item in ws["subjectsOverview"]]
        self.assertEqual(overview_subjects, ["Bengali", "Design", "Geography", "Mathematics"])
        self.assertTrue(all(item["totalTopics"] >= 6 for item in ws["subjectsOverview"]))

        # Mark a topic completed and change active focus topic on another subject
        geo_meta = s.call("GET", "/api/student/syllabus?subject=Geography")
        chosen_geo = geo_meta["topics"][1]
        ws_after_done = s.call("PUT", "/api/student/topic-progress", {
            "level": "Class 10",
            "subject": "Geography",
            "topic": chosen_geo,
            "completed": True,
        })
        geo_overview = next(item for item in ws_after_done["subjectsOverview"] if item["subject"] == "Geography")
        self.assertEqual(geo_overview["completedCount"], 1)
        self.assertIn(chosen_geo, geo_overview["completedTopics"])

        ws_active = s.call("PUT", "/api/student/active-topic", {
            "level": "Class 10",
            "subject": "Design",
            "topic": "Typography, Readability & Layout Hierarchy",
        })
        self.assertEqual(ws_active["profile"]["subject"], "Design")
        self.assertEqual(ws_active["lesson"]["topic"], "Typography, Readability & Layout Hierarchy")

        # Without GEMINI_API_KEY -> honest 503 (never returns fake saved demo questions)
        with patch.object(tutor_llm, "_gemini_client", return_value=None):
            err_res = s.call("POST", "/api/student/tests/generate", {
                "level": "Class 10",
                "subject": "Design",
                "topic": "Typography, Readability & Layout Hierarchy",
                "difficulty": "Hard",
                "languageMode": "English",
            }, expected=503)
            self.assertIn("GEMINI_API_KEY", err_res["detail"])

        # With mocked Gemini Google Search grounding -> returns exactly 15 fresh MCQs + citations
        class _Ann:
            def __init__(self, title, url):
                self.title = title
                self.url = url

        class _Block:
            def __init__(self):
                self.annotations = [_Ann("NCERT Textbook", "https://ncert.nic.in/")]

        class _Step:
            type = "model_output"
            content = [_Block()]

        class _FakeResp:
            output_text = json.dumps({
                "questions": [
                    {
                        "prompt": f"Hard Typography Q{i + 1}: which spacing principle improves readability?",
                        "options": [f"Correct {i + 1}", f"Wrong A {i + 1}", f"Wrong B {i + 1}", f"Wrong C {i + 1}"],
                        "answer": i % 4,
                        "explain": f"Explanation for Q{i + 1}.",
                    }
                    for i in range(15)
                ]
            })
            steps = [_Step()]

        class _FakeInteractions:
            def create(self, **kwargs):
                assert kwargs.get("tools") == [{"type": "google_search"}]
                return _FakeResp()

        class _FakeGenAI:
            interactions = _FakeInteractions()

        import study_api
        with patch.object(tutor_llm, "_gemini_client", return_value=_FakeGenAI()), patch.object(study_api, "is_gemini_enabled", return_value=True):
            gen_res = s.call("POST", "/api/student/tests/generate", {
                "level": "Class 10",
                "subject": "Design",
                "topic": "Typography, Readability & Layout Hierarchy",
                "difficulty": "Hard",
                "languageMode": "English",
            })
            self.assertEqual(gen_res["count"], 15)
            self.assertEqual(len(gen_res["questions"]), 15)
            self.assertEqual(gen_res["difficulty"], "Hard")
            self.assertEqual(gen_res["groundedBy"], "Google Search via Gemini")
            self.assertEqual(gen_res["sources"][0]["url"], "https://ncert.nic.in/")

        # Per-subject daily focus tracking: Bengali 15m + English 30m = 45m total
        f1 = s.call("POST", "/api/student/focus-complete", {
            "dateKey": "2026-12-26",
            "elapsedSeconds": 900,
            "completed": True,
            "subject": "Bengali",
        })
        f2 = s.call("POST", "/api/student/focus-complete", {
            "dateKey": "2026-12-26",
            "elapsedSeconds": 1800,
            "completed": True,
            "subject": "English",
        })
        day_stats = f2["profile"]["days"]["2026-12-26"]
        self.assertEqual(day_stats["minutes"], 45)
        self.assertEqual(day_stats["bySubject"]["Bengali"]["minutes"], 15)
        self.assertEqual(day_stats["bySubject"]["English"]["minutes"], 30)
        self.assertEqual(f1["profile"]["days"]["2026-12-26"]["bySubject"]["Bengali"]["minutes"], 15)


if __name__ == "__main__":
    unittest.main()
