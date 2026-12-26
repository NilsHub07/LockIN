"""Geniffy learning memory layer for LockIN using the official geniffy Python SDK."""

import json
import os
from typing import Any

from geniffy import AuthenticationError, Geniffy, GeniffyError, NotFoundError

STATE_FILE_PATH = "/lockin/state.json"
CLASS_GAPS_FILE_PATH = "/lockin/class-gaps.json"
LEGACY_EXTERNAL_ID = "lockin-learning-gaps-v1"
LEGACY_MARKER = "\nLOCKIN_STATE_V1\n"

_CLIENT_CACHE: dict[tuple[str, str, str], Geniffy] = {}


def _env_key_tuple() -> tuple[str, str, str]:
    return (
        os.environ.get("GENIFFY_API_KEY", "").strip(),
        os.environ.get("GENIFFY_REGION", "").strip(),
        os.environ.get("GENIFFY_BASE_URL", "").strip(),
    )


def _client() -> Geniffy:
    key_tuple = _env_key_tuple()
    cached = _CLIENT_CACHE.get(key_tuple)
    if cached is not None:
        return cached
    client = Geniffy(timeout=15.0, max_retries=1, integration="lockin/1.0.0")
    _CLIENT_CACHE.clear()
    _CLIENT_CACHE[key_tuple] = client
    return client


def is_geniffy_enabled() -> bool:
    """Return True when a valid-looking Geniffy API key is configured in env or .env."""
    try:
        _client()
        return True
    except AuthenticationError:
        return False


def space_id_for(student_id: str) -> str:
    return student_id if student_id.startswith("lockin-") else f"lockin-{student_id}"


def class_space_id_for(class_id: str) -> str:
    return class_id if class_id.startswith("lockin-class-") else f"lockin-class-{class_id}"


def student_space(student_id: str) -> Geniffy:
    return _client().space(space_id_for(student_id))


def classroom_space(class_id: str) -> Geniffy:
    return _client().space(class_space_id_for(class_id))


def ensure_student_person(student_id: str, name: str, level: str, subject: str, language: str) -> None:
    mem = student_space(student_id)
    mem.set_person(
        name,
        about=f"Student in {level} studying {subject} (preferred language: {language}) on LockIN.",
    )


def sync_state_file(student_id: str, space_payload: dict[str, Any]) -> None:
    """Store exact structured LockIN active/mastered state in Geniffy files for lossless cross-session recovery."""
    mem = student_space(student_id)
    mem.files.put(
        STATE_FILE_PATH,
        json.dumps(space_payload, ensure_ascii=False, indent=2),
        labels={"app": "lockin", "kind": "state"},
    )


def read_state_file(student_id: str) -> dict[str, Any] | None:
    """Read structured LockIN state from Geniffy files (or legacy source if migrating)."""
    mem = student_space(student_id)
    try:
        stored = mem.files.get(STATE_FILE_PATH)
        return json.loads(stored.text) if stored.text.strip() else None
    except NotFoundError:
        pass
    try:
        legacy_text = mem.sources.text(external_id=LEGACY_EXTERNAL_ID)
        _, sep, saved = legacy_text.rpartition(LEGACY_MARKER)
        return json.loads(saved) if sep else None
    except (NotFoundError, ValueError):
        return None


def _entry_text(student_name: str, entry: dict[str, Any]) -> str:
    level = entry.get("level", "")
    subject = entry.get("subject", "")
    topic = entry.get("topic", "")
    prompt = entry.get("prompt", "")
    reasoning = entry.get("reasoning", "")
    trap = entry.get("diagnosedTrap", "")
    trap_line = f" Diagnosed thinking trap: {trap}." if trap else ""
    streak = int(entry.get("correctStreak") or 0)
    if entry.get("status") == "mastered":
        return (
            f"{student_name} mastered {topic} in {level} {subject} after "
            f"{max(2, streak)} consecutive correct reviews."
            f"{trap_line} Question: {prompt}. Resolved reasoning: {reasoning}."
        )
    if entry.get("lastAnswer"):
        progress_note = (
            f" Current mastery progress: {streak} of 2 consecutive correct recalls."
            if streak > 0
            else ""
        )
        return (
            f"{student_name} has an active learning gap in {level} {subject} on {topic}.{progress_note}{trap_line} "
            f"Question: {prompt}. Chosen wrong answer: {entry['lastAnswer']}. "
            f"Correct answer: {entry.get('correctAnswer', '')}. "
            f"Student's own words: {reasoning}."
        )
    return f"{student_name} recorded a study memory in {level} {subject} on {topic}:{trap_line} {reasoning}."


def sync_memory_entry(student_id: str, student_name: str, entry: dict[str, Any]) -> str:
    """Create or update an individual concept memory in the student's Geniffy space."""
    mem = student_space(student_id)
    qid = entry["questionId"]
    ext_id = f"lockin-mem-{qid}"
    kind_label = "gap" if entry.get("lastAnswer") else "study-note"
    src = mem.memories.add(
        _entry_text(student_name, entry),
        title=f"LockIN · {entry.get('topic', 'Study memory')}",
        external_id=ext_id,
        labels={
            "app": "lockin",
            "kind": kind_label,
            "level": str(entry.get("level", "")),
            "subject": str(entry.get("subject", "")),
            "status": str(entry.get("status", "active")),
        },
    )
    return src.id


def delete_memory_entry(student_id: str, question_id: str) -> None:
    """Delete an individual concept source and all facts learned only from it."""
    mem = student_space(student_id)
    try:
        mem.sources.delete(external_id=f"lockin-mem-{question_id}")
    except NotFoundError:
        pass


def sync_all(student_id: str, student_name: str, space_payload: dict[str, Any]) -> None:
    """Sync structured state file and individual memory entries to Geniffy."""
    sync_state_file(student_id, space_payload)
    for status in ("active", "mastered"):
        for item in space_payload.get(status, []):
            sync_memory_entry(student_id, student_name, {**item, "status": status})


def _serialize_ask_and_search(space_id: str, mem: Geniffy, query: str) -> dict[str, Any]:
    ans = mem.ask(query)
    sf = mem.search_full(query, limit=6)
    return {
        "mode": "geniffy",
        "spaceId": space_id,
        "question": ans.question,
        "answer": ans.answer,
        "message": ans.message,
        "why": ans.why,
        "citations": [
            {
                "id": m.id,
                "text": m.text,
                "kind": m.kind,
                "saidAt": m.said_at,
                "sourceTitle": m.source.title if m.source else "",
            }
            for m in ans.memories
        ],
        "matches": [
            {
                "id": m.id,
                "text": m.text,
                "kind": m.kind,
                "saidAt": m.said_at,
                "sourceTitle": m.source.title if m.source else "",
            }
            for m in sf.get("memories", [])
        ],
        "savedMatches": [
            {"text": s.get("text", ""), "status": s.get("status", "")}
            for s in sf.get("saved", [])
        ],
    }


def get_study_briefing(student_id: str, level: str, subject: str, topic: str) -> dict[str, Any]:
    """Fetch a fast Geniffy briefing, distilled lessons, episodes, and learned facts."""
    mem = student_space(student_id)
    brief_data = mem.briefing_full(cue=f"{level} {subject} {topic}", budget_chars=2200)
    page = mem.memories.list(limit=12)
    sources = mem.sources.list(limit=10)
    raw_lessons = list(brief_data.get("lessons") or [])[:5]
    raw_episodes = list(brief_data.get("episodes") or [])[:4]
    return {
        "spaceId": space_id_for(student_id),
        "briefingText": str(brief_data.get("briefing") or "").strip(),
        "learnedFacts": [
            {
                "id": m.id,
                "text": m.text,
                "kind": m.kind,
                "status": m.status,
                "saidAt": m.said_at,
                "sourceTitle": m.source.title if m.source else "",
            }
            for m in page.memories
        ],
        "lessons": [
            {
                "id": item.get("id"),
                "text": str(item.get("lesson") or item.get("text") or item.get("rule") or "").strip(),
                "when": str(item.get("when") or item.get("applies_when") or "").strip(),
                "why": str(item.get("why") or "").strip(),
            }
            for item in raw_lessons
            if item.get("lesson") or item.get("text") or item.get("rule")
        ],
        "episodes": [
            {
                "id": item.get("id"),
                "text": str(item.get("summary") or item.get("episode") or item.get("text") or "").strip(),
            }
            for item in raw_episodes
            if item.get("summary") or item.get("episode") or item.get("text")
        ],
        "totalFacts": page.total,
        "sourcesCount": sources.total,
        "recentSources": [
            {"id": s.id, "title": s.title, "status": s.status, "facts": s.facts}
            for s in sources.sources[:5]
        ],
    }


def get_memory_graph(student_id: str) -> dict[str, Any]:
    """Fetch Geniffy's entity/concept graph and nightly self-evaluation health score."""
    mem = student_space(student_id)
    graph_data: dict[str, Any] = {"nodes": [], "edges": []}
    health_data: dict[str, Any] = {}
    try:
        raw_graph = mem.graph()
        graph_data = {
            "nodes": list(raw_graph.get("nodes") or [])[:24],
            "edges": list(raw_graph.get("edges") or [])[:32],
            "typing": bool(raw_graph.get("typing", False)),
        }
    except (GeniffyError, OSError, ValueError, KeyError, TypeError):
        pass
    try:
        raw_health = mem.memory_health()
        if isinstance(raw_health, dict):
            health_data = raw_health
    except (GeniffyError, OSError, ValueError, KeyError, TypeError):
        pass
    return {"graph": graph_data, "health": health_data}


def ask_and_search(student_id: str, query: str) -> dict[str, Any]:
    """Ask Geniffy (strictly grounded, no guessing) and search matching study memories."""
    return _serialize_ask_and_search(space_id_for(student_id), student_space(student_id), query)


def recall_question_context(student_id: str, subject: str, topic: str, prompt: str) -> dict[str, Any]:
    """Pull relevant memories from Geniffy for a Quick Check question."""
    mem = student_space(student_id)
    res = mem.context_full(f"{subject} {topic}: {prompt}", limit=4, with_sources=True)
    raw_memories = res.get("memories") or []
    return {
        "mode": "geniffy",
        "found": bool(raw_memories),
        "context": str(res.get("context") or "").strip(),
        "memories": [
            {"id": m.get("id"), "text": m.get("text", ""), "saidAt": m.get("said_at")}
            for m in raw_memories
        ],
    }


def sync_classroom_patterns(
    class_id: str,
    classroom: dict[str, Any],
    class_size: int,
    misconceptions: list[dict[str, Any]],
    activities: list[dict[str, Any]],
    thinking_mistakes: list[dict[str, Any]] | None = None,
    syllabus_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Sync strictly anonymized classroom gap aggregates and shared syllabus (zero student PII) into lockin-class-{id}."""
    space_id = class_space_id_for(class_id)
    mem = classroom_space(class_id)
    traps = thinking_mistakes or []
    syllabus = syllabus_items or []
    snapshot = {
        "classroomName": classroom.get("name", ""),
        "level": classroom.get("level", ""),
        "subject": classroom.get("subject", ""),
        "classSize": class_size,
        "privacy": "anonymized_aggregates_and_shared_syllabus_no_student_names",
        "misconceptions": [
            {
                "topic": item.get("topic", ""),
                "count": int(item.get("count") or 0),
                "classSize": class_size,
                "prompt": item.get("prompt", ""),
                "nextStep": item.get("nextStep", ""),
            }
            for item in misconceptions
        ],
        "thinkingMistakes": [
            {
                "trap": t.get("trap", ""),
                "topic": t.get("topic", ""),
                "count": int(t.get("count") or 0),
                "classSize": class_size,
            }
            for t in traps
        ],
        "syllabusTitles": [s.get("title", "") for s in syllabus[:12]],
        "publishedActivities": [
            {"title": act.get("title", ""), "kind": act.get("kind", "")}
            for act in activities[:10]
        ],
    }
    mem.files.put(
        CLASS_GAPS_FILE_PATH,
        json.dumps(snapshot, ensure_ascii=False, indent=2),
        labels={"app": "lockin", "scope": "anonymized-classroom"},
    )
    if misconceptions or traps:
        lines = [
            f"Anonymized class insight summary for {classroom.get('name')} ({classroom.get('level')} {classroom.get('subject')}, {class_size} students; zero student names stored):"
        ]
        for t in traps[:8]:
            lines.append(f"- Thinking trap: {t.get('trap')} ({t.get('count')} of {class_size} students in {t.get('topic')}).")
        for item in misconceptions[:8]:
            lines.append(
                f"- {item.get('topic')}: {item.get('count')} of {class_size} students need review. "
                f"Suggested remediation: {item.get('nextStep')}"
            )
    else:
        lines = [
            f"Anonymized class status for {classroom.get('name')} ({classroom.get('level')} {classroom.get('subject')}, {class_size} students): zero unresolved class gaps currently recorded."
        ]
    mem.memories.add(
        "\n".join(lines),
        title=f"Anonymized class gaps · {classroom.get('subject', '')}",
        external_id=f"lockin-class-summary-{class_id}",
        labels={
            "app": "lockin",
            "scope": "anonymized-classroom",
            "level": str(classroom.get("level", "")),
            "subject": str(classroom.get("subject", "")),
        },
    )
    brief = mem.briefing_full(
        cue=f"{classroom.get('level', '')} {classroom.get('subject', '')} class thinking mistakes, syllabus, and next warm-up",
        budget_chars=1600,
    )
    return {
        "enabled": True,
        "synced": True,
        "spaceId": space_id,
        "zeroPii": True,
        "briefingText": str(brief.get("briefing") or "").strip(),
        "error": None,
    }


def sync_classroom_syllabus(class_id: str, syllabus_id: str, title: str, content_text: str) -> None:
    """Save teacher-uploaded chapter notes/PDF text into the shared classroom Geniffy space."""
    mem = classroom_space(class_id)
    excerpt = (content_text or "")[:12000]
    mem.files.put(
        f"/lockin/syllabus/{syllabus_id}.txt",
        excerpt,
        labels={"app": "lockin", "scope": "shared-syllabus"},
    )
    mem.memories.add(
        f"Shared classroom syllabus chapter: {title}\n\n{excerpt[:4000]}",
        title=f"Syllabus · {title}",
        external_id=f"lockin-syllabus-{syllabus_id}",
        labels={"app": "lockin", "scope": "shared-syllabus"},
    )


def delete_classroom_syllabus(class_id: str, syllabus_id: str) -> None:
    mem = classroom_space(class_id)
    try:
        mem.sources.delete(external_id=f"lockin-syllabus-{syllabus_id}")
    except NotFoundError:
        pass
    try:
        mem.files.delete(f"/lockin/syllabus/{syllabus_id}.txt")
    except (NotFoundError, GeniffyError):
        pass


def ask_classroom_insights(class_id: str, query: str) -> dict[str, Any]:
    """Query the anonymized classroom Geniffy space for aggregate teaching guidance."""
    return _serialize_ask_and_search(class_space_id_for(class_id), classroom_space(class_id), query)


__all__ = [
    "GeniffyError",
    "ask_and_search",
    "ask_classroom_insights",
    "class_space_id_for",
    "delete_classroom_syllabus",
    "delete_memory_entry",
    "ensure_student_person",
    "get_memory_graph",
    "get_study_briefing",
    "is_geniffy_enabled",
    "read_state_file",
    "recall_question_context",
    "space_id_for",
    "student_space",
    "sync_all",
    "sync_classroom_patterns",
    "sync_classroom_syllabus",
    "sync_memory_entry",
    "sync_state_file",
]
