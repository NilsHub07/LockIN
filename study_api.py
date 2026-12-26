"""Student study plan, focus sessions, quick checks, learning memory, and Geniffy recall APIs."""

import re
from datetime import datetime, timezone
from typing import Any, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from auth import (
    clean_required,
    create_session,
    hash_password,
    normalize_email,
    optional_student,
    optional_teacher,
    require_student,
    revoke_session,
    verify_password,
)
from curriculum_data import CLASS_LEVELS, LANGUAGES, lesson_for, subjects_by_level, subjects_for, topics_for
from geniffy_service import (
    GeniffyError,
    ask_and_search,
    delete_memory_entry,
    ensure_student_person,
    get_memory_graph,
    get_study_briefing,
    is_geniffy_enabled,
    read_state_file,
    recall_question_context,
    space_id_for,
    sync_all,
    sync_memory_entry,
    sync_state_file,
)
from progress_storage import (
    Classroom,
    ClassroomActivity,
    ClassroomEnrollment,
    ClassroomSubmission,
    ClassroomSyllabus,
    LearningMemory,
    StudentAccount,
    database_url,
    get_db,
    utcnow,
)
from tutor_llm import (
    diagnose_and_reply,
    generate_15_question_test,
    generate_variant_question,
    is_gemini_enabled,
    localize_questions,
    normalize_lang_mode,
)

router = APIRouter(prefix="/api")


def _student_totals(student: StudentAccount) -> tuple[int, int]:
    total_seconds = sum(
        int(day.get("seconds", int(day.get("minutes", 0)) * 60))
        for day in (student.days or {}).values()
    )
    return total_seconds // 60, len(student.checks or [])


def _serialize_student(student: StudentAccount) -> dict[str, Any]:
    minutes, check_count = _student_totals(student)
    return {
        "id": student.id,
        "name": student.name,
        "email": student.email,
        "level": student.level,
        "subjects": list(student.subjects or [student.subject]),
        "subject": student.subject,
        "language": student.language,
        "goal": student.goal,
        "days": dict(student.days or {}),
        "checks": list(student.checks or []),
        "customLessons": dict(student.custom_lessons or {}),
        "completedTopics": dict(student.completed_topics or {}),
        "activeTopics": dict(student.active_topics or {}),
        "focusDraft": student.focus_draft,
        "totalMinutes": minutes,
        "totalChecks": check_count,
    }


def _serialize_memory(mem: LearningMemory) -> dict[str, Any]:
    return {
        "id": mem.id,
        "questionId": mem.question_id,
        "level": mem.level,
        "subject": mem.subject,
        "topic": mem.topic,
        "prompt": mem.prompt,
        "correctAnswer": mem.correct_answer,
        "lastAnswer": mem.last_answer,
        "reasoning": mem.reasoning,
        "diagnosedTrap": mem.diagnosed_trap,
        "reviews": mem.reviews,
        "correctStreak": mem.correct_streak,
        "status": mem.status,
        "createdAt": mem.created_at.isoformat(),
        "lastSeenAt": mem.last_seen_at.isoformat(),
        "masteredAt": mem.mastered_at.isoformat() if mem.mastered_at else None,
    }


def _memories_payload(db: Session, student_id: str) -> dict[str, list[dict[str, Any]]]:
    rows = (
        db.query(LearningMemory)
        .filter(LearningMemory.student_id == student_id)
        .order_by(LearningMemory.last_seen_at.desc())
        .all()
    )
    return {
        "active": [_serialize_memory(m) for m in rows if m.status == "active"],
        "mastered": [_serialize_memory(m) for m in rows if m.status == "mastered"],
    }


def _disabled_geniffy_status(student_id: str) -> dict[str, Any]:
    return {
        "enabled": False,
        "synced": False,
        "spaceId": space_id_for(student_id),
        "error": None,
        "briefingText": "",
        "learnedFacts": [],
        "totalFacts": 0,
        "sourcesCount": 0,
    }


def _sync_entry_and_state(
    db: Session,
    student: StudentAccount,
    entry: dict[str, Any] | None = None,
    deleted_qid: str | None = None,
) -> dict[str, Any]:
    if not is_geniffy_enabled():
        return _disabled_geniffy_status(student.id)
    space_payload = _memories_payload(db, student.id)
    try:
        if deleted_qid:
            delete_memory_entry(student.id, deleted_qid)
        elif entry:
            sync_memory_entry(student.id, student.name, entry)
        sync_state_file(student.id, space_payload)
        return {
            "enabled": True,
            "synced": True,
            "spaceId": space_id_for(student.id),
            "error": None,
        }
    except (GeniffyError, OSError, ValueError, KeyError, TypeError) as exc:
        return {
            "enabled": True,
            "synced": False,
            "spaceId": space_id_for(student.id),
            "error": f"Geniffy sync paused ({exc}); saved safely in LockIN database.",
        }


def _hydrate_and_brief_geniffy(db: Session, student: StudentAccount, lesson_title: str) -> dict[str, Any]:
    """Hydrate missing memories from Geniffy across sessions/restarts and fetch live study briefing."""
    if not is_geniffy_enabled():
        return _disabled_geniffy_status(student.id)
    try:
        remote = read_state_file(student.id)
        if remote:
            now = utcnow()
            changed = False
            for status in ("active", "mastered"):
                for item in remote.get(status, []):
                    qid = str(item.get("questionId") or "")
                    if not qid:
                        continue
                    mem_id = f"{student.id}:{qid}"
                    if db.get(LearningMemory, mem_id):
                        continue
                    db.add(
                        LearningMemory(
                            id=mem_id,
                            student_id=student.id,
                            question_id=qid,
                            level=str(item.get("level") or student.level),
                            subject=str(item.get("subject") or student.subject),
                            topic=str(item.get("topic") or student.subject),
                            prompt=str(item.get("prompt") or ""),
                            correct_answer=str(item.get("correctAnswer") or ""),
                            last_answer=str(item.get("lastAnswer") or ""),
                            reasoning=str(item.get("reasoning") or ""),
                            reviews=int(item.get("reviews") or 0),
                            correct_streak=int(item.get("correctStreak") or 0),
                            status=status,
                            created_at=now,
                            last_seen_at=now,
                            mastered_at=now if status == "mastered" else None,
                            updated_at=now,
                        )
                    )
                    changed = True
            if changed:
                db.commit()
        brief = get_study_briefing(student.id, student.level, student.subject, lesson_title)
        return {
            "enabled": True,
            "synced": True,
            "error": None,
            **brief,
        }
    except (GeniffyError, OSError, ValueError, KeyError, TypeError) as exc:
        return {
            "enabled": True,
            "synced": False,
            "spaceId": space_id_for(student.id),
            "error": f"Could not reach Geniffy ({exc}); using LockIN database.",
            "briefingText": "",
            "learnedFacts": [],
            "totalFacts": 0,
            "sourcesCount": 0,
        }


def _classroom_summary_for_student(db: Session, student: StudentAccount) -> dict[str, Any]:
    enrollments = db.query(ClassroomEnrollment).filter_by(student_id=student.id).all()
    class_ids = [e.classroom_id for e in enrollments]
    if not class_ids:
        return {"enrolledCount": 0, "pendingCount": 0, "lessons": []}

    classrooms = {c.id: c for c in db.query(Classroom).filter(Classroom.id.in_(class_ids)).all()}
    activities = (
        db.query(ClassroomActivity)
        .filter(ClassroomActivity.classroom_id.in_(class_ids))
        .order_by(ClassroomActivity.created_at.desc())
        .all()
    )
    submitted_ids = {
        s.activity_id
        for s in db.query(ClassroomSubmission).filter_by(student_id=student.id).all()
    }
    pending = sum(
        1 for a in activities if a.kind in ("assignment", "test") and a.id not in submitted_ids
    )
    lessons = [
        {
            "id": a.id,
            "classroomId": a.classroom_id,
            "classroomName": classrooms[a.classroom_id].name if a.classroom_id in classrooms else "",
            "subject": classrooms[a.classroom_id].subject if a.classroom_id in classrooms else "",
            "title": a.title,
            "instructions": a.instructions,
            "notes": list(a.notes or []),
            "createdAt": a.created_at.isoformat(),
        }
        for a in activities
        if a.kind == "lesson"
    ]
    return {"enrolledCount": len(class_ids), "pendingCount": pending, "lessons": lessons}


def _subject_syllabus_summary(student: StudentAccount, subject: str, level: str | None = None) -> dict[str, Any]:
    lvl = level if level in CLASS_LEVELS else student.level
    key = f"{lvl}|{subject}"
    topics = topics_for(lvl, subject, student.custom_lessons)
    done_list = [t for t in ((student.completed_topics or {}).get(key) or []) if t in topics]
    chosen = (student.active_topics or {}).get(key)
    active_topic = chosen if chosen in topics else (topics[0] if topics else subject)
    return {
        "level": lvl,
        "subject": subject,
        "topics": topics,
        "completedTopics": done_list,
        "activeTopic": active_topic,
        "completedCount": len(done_list),
        "totalTopics": len(topics),
    }


def _workspace_payload(db: Session, student: StudentAccount, geniffy_status: dict | None = None) -> dict[str, Any]:
    db_url = database_url()
    db_kind = "postgresql" if db_url.startswith("postgresql") else "sqlite"
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    subjects = list(student.subjects or [student.subject])
    if student.subject not in subjects:
        subjects.insert(0, student.subject)
    overview = [_subject_syllabus_summary(student, subj) for subj in subjects]
    active_meta = next((item for item in overview if item["subject"] == student.subject), None)
    if active_meta and active_meta["activeTopic"] and not lesson.get("isCustom"):
        lesson = {**lesson, "topic": active_meta["activeTopic"]}
    return {
        "profile": _serialize_student(student),
        "lesson": lesson,
        "subjectsOverview": overview,
        "memories": _memories_payload(db, student.id),
        "classroomSummary": _classroom_summary_for_student(db, student),
        "storage": {
            "database": db_kind,
            "geniffy": geniffy_status or _disabled_geniffy_status(student.id),
            "geminiEnabled": is_gemini_enabled(),
        },
    }


def _record_day_seconds(student: StudentAccount, date_key: str, elapsed: int, subject: str | None, count_session: bool):
    days = dict(student.days or {})
    day = dict(days.get(date_key) or {"seconds": 0, "minutes": 0, "sessions": 0})
    day["seconds"] = int(day.get("seconds", 0)) + elapsed
    day["minutes"] = day["seconds"] // 60
    if count_session:
        day["sessions"] = int(day.get("sessions", 0)) + 1
    if subject:
        by_subj = dict(day.get("bySubject") or {})
        s_entry = dict(by_subj.get(subject) or {"seconds": 0, "minutes": 0, "sessions": 0})
        s_entry["seconds"] = int(s_entry.get("seconds", 0)) + elapsed
        s_entry["minutes"] = s_entry["seconds"] // 60
        if count_session:
            s_entry["sessions"] = int(s_entry.get("sessions", 0)) + 1
        by_subj[subject] = s_entry
        day["bySubject"] = by_subj
    days[date_key] = day
    student.days = days


def _fold_open_focus(student: StudentAccount):
    draft = student.focus_draft
    if not draft:
        return
    duration = int(draft.get("durationSeconds") or 900)
    seconds_left = int(draft.get("secondsLeft") or duration)
    elapsed = max(0, duration - seconds_left)
    date_key = str(draft.get("dateKey") or datetime.now(timezone.utc).strftime("%Y-%m-%d"))
    draft_subject = str(draft.get("subject") or student.subject)
    if elapsed > 0:
        _record_day_seconds(student, date_key, elapsed, draft_subject, count_session=True)
    student.focus_draft = None


def _normalize_subjects(subjects: list[str] | None, active_subject: str | None, level: str) -> tuple[list[str], str]:
    cleaned = []
    for item in subjects or []:
        s = item.strip()
        if s and s not in cleaned:
            if len(s) > 80:
                raise HTTPException(422, "Subject names must be 80 characters or fewer.")
            cleaned.append(s)
    if active_subject:
        primary = active_subject.strip()
        if len(primary) > 80:
            raise HTTPException(422, "Subject name must be 80 characters or fewer.")
        if primary and primary not in cleaned:
            cleaned.append(primary)
    if not cleaned:
        fallback = subjects_for(level)[0] if subjects_for(level) else "Mathematics"
        cleaned = [fallback]
    primary = active_subject.strip() if active_subject and active_subject.strip() in cleaned else cleaned[0]
    return cleaned, primary


class StudentRegisterInput(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    email: str = Field(min_length=3, max_length=160)
    password: str = Field(min_length=6, max_length=128)
    level: str = Field(default="Class 10")
    subjects: list[str] = Field(default_factory=lambda: ["Mathematics"], min_length=1, max_length=20)
    subject: str | None = None
    language: str = Field(default="English")
    goal: int = Field(default=30, ge=10, le=180)


class StudentLoginInput(BaseModel):
    email: str = Field(min_length=3, max_length=160)
    password: str = Field(min_length=1, max_length=128)


class StudentProfileUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    level: str = Field(default="Class 10")
    subjects: list[str] = Field(min_length=1, max_length=20)
    subject: str | None = None
    language: str = Field(default="English")
    goal: int = Field(ge=10, le=180)


class ActiveSubjectInput(BaseModel):
    subject: str = Field(min_length=1, max_length=80)


class CustomLessonInput(BaseModel):
    level: str = Field(min_length=1, max_length=32)
    subject: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=120)
    notes: list[str] = Field(min_length=1, max_length=30)
    questions: list[list[str]] = Field(min_length=3, max_length=3)


class FocusDraftInput(BaseModel):
    level: str | None = None
    subject: str | None = None
    dateKey: str | None = None
    secondsLeft: int = Field(ge=0, le=7200)
    durationSeconds: int = Field(default=900, ge=60, le=7200)


class FocusCompleteInput(BaseModel):
    dateKey: str = Field(min_length=8, max_length=16)
    elapsedSeconds: int = Field(ge=0, le=86400)
    completed: bool = True
    subject: str | None = Field(default=None, max_length=80)
    topic: str | None = Field(default=None, max_length=200)


class CheckAnswerInput(BaseModel):
    questionId: str = Field(min_length=1, max_length=160)
    level: str = Field(min_length=1, max_length=32)
    subject: str = Field(min_length=1, max_length=80)
    topic: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=1000)
    options: list[str] = Field(min_length=2, max_length=6)
    correctIndex: int = Field(ge=0, le=5)
    selectedIndex: int = Field(ge=0, le=5)
    explain: str = Field(default="", max_length=1000)
    reasoning: str = Field(default="", max_length=2000)
    languageMode: str | None = Field(default=None, max_length=24)


class VariantRequestInput(BaseModel):
    questionId: str = Field(default="", max_length=160)
    level: str = Field(default="Class 10", max_length=32)
    subject: str = Field(default="Mathematics", max_length=80)
    topic: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=1000)
    options: list[str] = Field(min_length=2, max_length=6)
    correctIndex: int = Field(ge=0, le=5)
    explain: str = Field(default="", max_length=1000)
    diagnosedTrap: str = Field(default="", max_length=240)
    languageMode: str | None = Field(default=None, max_length=24)


class LocalizeQuestionsInput(BaseModel):
    questions: list[dict[str, Any]] = Field(min_length=1, max_length=20)
    languageMode: str = Field(default="English", max_length=24)


class TopicProgressInput(BaseModel):
    level: str = Field(default="Class 10", max_length=32)
    subject: str = Field(min_length=1, max_length=80)
    topic: str = Field(min_length=1, max_length=200)
    completed: bool = True


class ActiveTopicInput(BaseModel):
    level: str = Field(default="Class 10", max_length=32)
    subject: str = Field(min_length=1, max_length=80)
    topic: str = Field(min_length=1, max_length=200)


class GenerateTestInput(BaseModel):
    level: str = Field(default="Class 10", max_length=32)
    subject: str = Field(min_length=1, max_length=80)
    topic: str = Field(min_length=1, max_length=200)
    difficulty: Literal["Easy", "Moderate", "Hard"] = "Moderate"
    languageMode: str | None = Field(default=None, max_length=24)


class CheckSummaryInput(BaseModel):
    date: str = Field(min_length=8, max_length=16)
    level: str = Field(min_length=1, max_length=32)
    subject: str = Field(min_length=1, max_length=80)
    kind: Literal["topic", "review", "retake"] = "topic"
    correct: int = Field(ge=0, le=50)
    total: int = Field(ge=1, le=50)


class AddMemoryInput(BaseModel):
    level: str = Field(default="Class 10", max_length=32)
    subject: str = Field(default="Mathematics", max_length=80)
    topic: str = Field(min_length=1, max_length=200)
    note: str = Field(min_length=1, max_length=2000)


class MemoryCorrectInput(BaseModel):
    reasoning: str = Field(max_length=2000)


class MemoryAskInput(BaseModel):
    query: str = Field(min_length=1, max_length=500)


class MemoryContextInput(BaseModel):
    subject: str = Field(min_length=1, max_length=80)
    topic: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=1000)


@router.get("/session")
def get_session_status(
    student: StudentAccount | None = Depends(optional_student),
    teacher=Depends(optional_teacher),
):
    return {
        "student": (
            {"id": student.id, "name": student.name, "email": student.email, "level": student.level, "subject": student.subject}
            if student
            else None
        ),
        "teacher": (
            {"id": teacher.id, "name": teacher.name, "email": teacher.email, "subjectFocus": teacher.subject_focus}
            if teacher
            else None
        ),
        "geniffyEnabled": is_geniffy_enabled(),
        "geminiEnabled": is_gemini_enabled(),
    }


@router.get("/curriculum")
def get_curriculum():
    return {
        "levels": CLASS_LEVELS,
        "languages": LANGUAGES,
        "subjectsByLevel": subjects_by_level(),
    }


@router.post("/student/auth/register", status_code=201)
def register_student(payload: StudentRegisterInput, response: Response, db: Session = Depends(get_db)):
    name = clean_required(payload.name, "Name", 80)
    email = normalize_email(payload.email)
    if db.query(StudentAccount).filter_by(email=email).first():
        raise HTTPException(409, "A student account with this email already exists.")
    level = payload.level if payload.level in CLASS_LEVELS else "Class 10"
    language = payload.language if payload.language in LANGUAGES else "English"
    subjects, primary = _normalize_subjects(payload.subjects, payload.subject, level)
    student = StudentAccount(
        name=name,
        email=email,
        password_hash=hash_password(payload.password),
        level=level,
        subjects=subjects,
        subject=primary,
        language=language,
        goal=payload.goal,
    )
    db.add(student)
    db.commit()
    db.refresh(student)
    create_session(db, response, student.id, "student")
    geniffy_status = None
    if is_geniffy_enabled():
        try:
            ensure_student_person(student.id, student.name, student.level, student.subject, student.language)
            lesson = lesson_for(student.level, student.subject, student.custom_lessons)
            geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
        except (GeniffyError, OSError, ValueError) as exc:
            geniffy_status = {**_disabled_geniffy_status(student.id), "enabled": True, "error": str(exc)}
    return _workspace_payload(db, student, geniffy_status)


@router.post("/student/auth/login")
def login_student(payload: StudentLoginInput, response: Response, db: Session = Depends(get_db)):
    email = normalize_email(payload.email)
    student = db.query(StudentAccount).filter_by(email=email).first()
    if not student or not verify_password(payload.password, student.password_hash):
        raise HTTPException(401, "Invalid student email or password.")
    create_session(db, response, student.id, "student")
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.post("/student/auth/logout")
def logout_student(request: Request, response: Response, db: Session = Depends(get_db)):
    revoke_session(request, response, db, "student")
    return {"ok": True}


@router.get("/student/workspace")
def get_student_workspace(
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.put("/student/profile")
def update_student_profile(
    payload: StudentProfileUpdate,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    level = payload.level if payload.level in CLASS_LEVELS else "Class 10"
    language = payload.language if payload.language in LANGUAGES else "English"
    subjects, primary = _normalize_subjects(payload.subjects, payload.subject, level)
    if student.level != level or student.subject != primary:
        _fold_open_focus(student)
    student.name = clean_required(payload.name, "Name", 80)
    student.level = level
    student.subjects = subjects
    student.subject = primary
    student.language = language
    student.goal = payload.goal
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    if is_geniffy_enabled():
        try:
            ensure_student_person(student.id, student.name, student.level, student.subject, student.language)
        except (GeniffyError, OSError, ValueError):
            pass
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.put("/student/active-subject")
def set_active_subject(
    payload: ActiveSubjectInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    subject = clean_required(payload.subject, "Subject", 80)
    subjects = list(student.subjects or [])
    if subject not in subjects:
        subjects.append(subject)
        student.subjects = subjects
    if student.subject != subject:
        _fold_open_focus(student)
        student.subject = subject
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.put("/student/custom-lesson")
def save_custom_lesson(
    payload: CustomLessonInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    level = payload.level if payload.level in CLASS_LEVELS else student.level
    subject = clean_required(payload.subject, "Subject", 80)
    title = clean_required(payload.title, "Topic name", 120)
    notes = [line.strip() for line in payload.notes if line.strip()]
    if not notes:
        raise HTTPException(422, "Add at least one study note.")
    cleaned_questions = []
    for row in payload.questions:
        if len(row) != 5 or any(not cell.strip() for cell in row):
            raise HTTPException(422, "Fill every field for all three questions.")
        cells = [cell.strip() for cell in row]
        if len({cells[1].lower(), cells[2].lower(), cells[3].lower()}) != 3:
            raise HTTPException(422, "Use three different answers for each question.")
        cleaned_questions.append(cells)

    lessons = dict(student.custom_lessons or {})
    lessons[f"{level}|{subject}"] = {
        "title": title,
        "notes": notes,
        "questions": cleaned_questions,
    }
    student.custom_lessons = lessons
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.put("/student/focus-draft")
def save_focus_draft(
    payload: FocusDraftInput | None = None,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    student.focus_draft = payload.model_dump() if payload else None
    student.updated_at = utcnow()
    db.commit()
    return {"focusDraft": student.focus_draft}


@router.delete("/student/focus-draft")
def clear_focus_draft(
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    student.focus_draft = None
    student.updated_at = utcnow()
    db.commit()
    return {"focusDraft": None}


@router.post("/student/focus-complete")
def complete_focus_session(
    payload: FocusCompleteInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    target_subject = (payload.subject or student.subject or "").strip()[:80] or student.subject
    _record_day_seconds(
        student,
        payload.dateKey,
        payload.elapsedSeconds,
        target_subject,
        count_session=(payload.elapsedSeconds > 0 or payload.completed),
    )
    student.focus_draft = None
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, payload.topic or lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.post("/student/check-answer")
def submit_check_answer(
    payload: CheckAnswerInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    if payload.correctIndex >= len(payload.options) or payload.selectedIndex >= len(payload.options):
        raise HTTPException(422, "Selected answer is out of range.")
    correct = payload.selectedIndex == payload.correctIndex
    reasoning = payload.reasoning.strip()
    if not correct and not reasoning:
        raise HTTPException(422, "Please share why you chose that answer or mark it as unsure.")

    now = utcnow()
    mem_id = f"{student.id}:{payload.questionId}"
    mem = db.get(LearningMemory, mem_id)
    mastery = None
    entry_changed = None
    lang_mode = normalize_lang_mode(payload.languageMode or student.language)

    geniffy_briefing = ""
    if is_geniffy_enabled():
        try:
            brief = get_study_briefing(student.id, payload.level, payload.subject, payload.topic)
            geniffy_briefing = brief.get("briefingText", "")
        except (GeniffyError, OSError, ValueError, KeyError, TypeError):
            geniffy_briefing = ""

    tutor_reply = diagnose_and_reply(
        student_name=student.name,
        level=payload.level,
        subject=payload.subject,
        topic=payload.topic,
        prompt=payload.prompt,
        chosen_answer=payload.options[payload.selectedIndex],
        correct_answer=payload.options[payload.correctIndex],
        explanation=payload.explain,
        reasoning=reasoning,
        correct=correct,
        geniffy_briefing=geniffy_briefing,
        language_mode=lang_mode,
    )

    if correct:
        if mem and mem.status == "active":
            mem.reviews += 1
            mem.correct_streak += 1
            mem.last_seen_at = now
            mem.updated_at = now
            if mem.correct_streak >= 2:
                mem.status = "mastered"
                mem.mastered_at = now
                mastery = {"mastered": True, "correctStreak": mem.correct_streak}
            else:
                mastery = {"mastered": False, "correctStreak": mem.correct_streak}
            entry_changed = _serialize_memory(mem)
            db.commit()
    else:
        if not mem:
            mem = LearningMemory(
                id=mem_id,
                student_id=student.id,
                question_id=payload.questionId,
                level=payload.level,
                subject=payload.subject,
                topic=payload.topic,
                prompt=payload.prompt,
                correct_answer=payload.options[payload.correctIndex],
                created_at=now,
            )
            db.add(mem)
        mem.level = payload.level
        mem.subject = payload.subject
        mem.topic = payload.topic
        mem.prompt = payload.prompt
        mem.correct_answer = payload.options[payload.correctIndex]
        mem.last_answer = payload.options[payload.selectedIndex]
        mem.reasoning = reasoning
        mem.diagnosed_trap = tutor_reply.get("diagnosedTrap", "")[:240]
        mem.correct_streak = 0
        mem.status = "active"
        mem.mastered_at = None
        mem.last_seen_at = now
        mem.updated_at = now
        db.commit()
        entry_changed = _serialize_memory(mem)

    geniffy_status = _sync_entry_and_state(db, student, entry=entry_changed)
    return {
        "correct": correct,
        "mastery": mastery,
        "tutorReply": tutor_reply,
        "memories": _memories_payload(db, student.id),
        "geniffy": geniffy_status,
    }


def _student_syllabus_excerpt(db: Session, student_id: str, subject: str) -> str:
    enrollments = db.query(ClassroomEnrollment).filter_by(student_id=student_id).all()
    class_ids = [e.classroom_id for e in enrollments]
    if not class_ids:
        return ""
    matching = [
        c.id for c in db.query(Classroom).filter(Classroom.id.in_(class_ids), Classroom.subject == subject).all()
    ]
    if not matching:
        return ""
    latest = (
        db.query(ClassroomSyllabus)
        .filter(ClassroomSyllabus.classroom_id.in_(matching))
        .order_by(ClassroomSyllabus.created_at.desc())
        .first()
    )
    return latest.content_text[:1200] if latest else ""


@router.post("/student/check-variant")
def create_variant_question(
    payload: VariantRequestInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Generate a fresh variant MCQ testing the exact same concept/trap without repeating the prompt."""
    if payload.correctIndex >= len(payload.options):
        raise HTTPException(422, "Correct answer index out of range.")
    lang_mode = normalize_lang_mode(payload.languageMode or student.language)
    briefing_text = ""
    if is_geniffy_enabled():
        try:
            brief = get_study_briefing(student.id, payload.level, payload.subject, payload.topic)
            briefing_text = brief.get("briefingText", "")
        except (GeniffyError, OSError, ValueError, KeyError, TypeError):
            briefing_text = ""
    syllabus_excerpt = _student_syllabus_excerpt(db, student.id, payload.subject)
    variant = generate_variant_question(
        level=payload.level,
        subject=payload.subject,
        topic=payload.topic,
        original_prompt=payload.prompt,
        original_options=payload.options,
        correct_answer=payload.options[payload.correctIndex],
        explain=payload.explain,
        diagnosed_trap=payload.diagnosedTrap,
        geniffy_briefing=briefing_text,
        syllabus_excerpt=syllabus_excerpt,
        language_mode=lang_mode,
    )
    return {"question": variant}


@router.post("/student/localize-questions")
def localize_check_questions(
    payload: LocalizeQuestionsInput,
    student: StudentAccount = Depends(require_student),
):
    """Adapt Check-In prompts and explanations into English, Bengali (বাংলা), or Banglish."""
    localized, mode = localize_questions(payload.questions, payload.languageMode or student.language)
    return {"languageMode": normalize_lang_mode(payload.languageMode), "mode": mode, "questions": localized}


@router.get("/student/danger-list")
def get_danger_list(
    subject: str | None = None,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Build a 5-minute before-the-exam Danger List strictly from active traps and 1/2 almost-there topics."""
    query = db.query(LearningMemory).filter(
        LearningMemory.student_id == student.id,
        LearningMemory.status == "active",
    )
    if subject:
        query = query.filter(LearningMemory.subject == subject)
    rows = query.order_by(LearningMemory.correct_streak.asc(), LearningMemory.last_seen_at.desc()).all()
    traps = []
    almost_there = []
    for m in rows:
        item = {
            **_serialize_memory(m),
            "quickTip": m.diagnosed_trap or m.reasoning or f"Revisit the core rule for {m.topic}.",
        }
        if m.correct_streak >= 1:
            almost_there.append(item)
        else:
            traps.append(item)
    return {
        "estimatedMinutes": 5,
        "totalCount": len(traps) + len(almost_there),
        "activeTraps": traps[:6],
        "almostThere": almost_there[:6],
        "focusSubject": subject or student.subject,
    }


@router.post("/student/checks")
def record_check_summary(
    payload: CheckSummaryInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    checks = list(student.checks or [])
    checks.append(payload.model_dump())
    student.checks = checks
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.post("/student/memories", status_code=201)
def add_study_memory(
    payload: AddMemoryInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Allow a student to directly record a new study memory or misconception into DB + Geniffy."""
    topic = clean_required(payload.topic, "Topic", 200)
    note = clean_required(payload.note, "Study memory note", 2000)
    level = payload.level if payload.level in CLASS_LEVELS else student.level
    subject = clean_required(payload.subject, "Subject", 80)

    qid = f"note-{uuid4().hex[:8]}"
    mem_id = f"{student.id}:{qid}"
    now = utcnow()
    mem = LearningMemory(
        id=mem_id,
        student_id=student.id,
        question_id=qid,
        level=level,
        subject=subject,
        topic=topic,
        prompt=topic,
        correct_answer="",
        last_answer="",
        reasoning=note,
        reviews=0,
        correct_streak=0,
        status="active",
        created_at=now,
        last_seen_at=now,
        updated_at=now,
    )
    db.add(mem)
    db.commit()
    db.refresh(mem)
    entry = _serialize_memory(mem)
    geniffy_status = _sync_entry_and_state(db, student, entry=entry)
    return {
        "memory": entry,
        "memories": _memories_payload(db, student.id),
        "geniffy": geniffy_status,
    }


@router.put("/student/memories/{memory_id}")
def correct_memory(
    memory_id: str,
    payload: MemoryCorrectInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    mem = db.get(LearningMemory, memory_id)
    if not mem or mem.student_id != student.id:
        raise HTTPException(404, "Learning memory not found.")
    mem.reasoning = payload.reasoning.strip() or "No explanation recorded yet."
    mem.updated_at = utcnow()
    db.commit()
    db.refresh(mem)
    geniffy_status = _sync_entry_and_state(db, student, entry=_serialize_memory(mem))
    return {"memories": _memories_payload(db, student.id), "geniffy": geniffy_status}


@router.delete("/student/memories/{memory_id}")
def forget_memory(
    memory_id: str,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    mem = db.get(LearningMemory, memory_id)
    if not mem or mem.student_id != student.id:
        raise HTTPException(404, "Learning memory not found.")
    qid = mem.question_id
    db.delete(mem)
    db.commit()
    geniffy_status = _sync_entry_and_state(db, student, deleted_qid=qid)
    return {"memories": _memories_payload(db, student.id), "geniffy": geniffy_status}


@router.post("/student/memories/sync-geniffy")
def retry_geniffy_sync(
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    if not is_geniffy_enabled():
        return {"geniffy": _disabled_geniffy_status(student.id), "memories": _memories_payload(db, student.id)}
    try:
        ensure_student_person(student.id, student.name, student.level, student.subject, student.language)
        lesson = lesson_for(student.level, student.subject, student.custom_lessons)
        geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
        sync_all(student.id, student.name, _memories_payload(db, student.id))
        geniffy_status = _hydrate_and_brief_geniffy(db, student, lesson["title"])
    except (GeniffyError, OSError, ValueError, KeyError, TypeError) as exc:
        geniffy_status = {
            "enabled": True,
            "synced": False,
            "spaceId": space_id_for(student.id),
            "error": f"Geniffy sync failed ({exc}); records remain saved in LockIN database.",
            "briefingText": "",
            "learnedFacts": [],
            "totalFacts": 0,
            "sourcesCount": 0,
        }
    return {"geniffy": geniffy_status, "memories": _memories_payload(db, student.id)}


@router.post("/student/memories/ask")
def ask_study_memory(
    payload: MemoryAskInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Query the student's Geniffy memory space via ask() and search_full() (strictly grounded)."""
    query = clean_required(payload.query, "Question", 500)
    if is_geniffy_enabled():
        try:
            return ask_and_search(student.id, query)
        except (GeniffyError, OSError, ValueError, KeyError, TypeError) as exc:
            raise HTTPException(502, f"Geniffy memory search failed: {exc}") from None

    stopwords = {"what", "am", "is", "are", "was", "the", "a", "an", "my", "me", "i", "do", "did", "have", "in", "on", "of", "for", "with", "to", "still", "which", "notes", "topics"}
    raw_terms = re.findall(r"[a-z0-9]+", query.lower())
    terms = [t for t in raw_terms if len(t) > 1 and t not in stopwords]
    want_active = any(t in {"missing", "active", "gap", "gaps", "struggle", "missed", "review"} for t in raw_terms)
    want_mastered = any(t in {"master", "mastered", "cleared", "improved", "improving"} for t in raw_terms)
    rows = db.query(LearningMemory).filter(LearningMemory.student_id == student.id).all()
    matches = []
    for m in rows:
        blob = f"{m.subject} {m.topic} {m.prompt} {m.reasoning} {m.last_answer}".lower()
        status_hit = (want_active and m.status == "active") or (want_mastered and m.status == "mastered")
        content_terms = [t for t in terms if t not in {"missing", "active", "gap", "gaps", "struggle", "missed", "review", "master", "mastered", "cleared", "improved", "improving"}]
        text_hit = bool(content_terms) and any(t in blob for t in content_terms)
        if status_hit or text_hit or (not terms and not want_active and not want_mastered):
            matches.append(
                {
                    "id": m.id,
                    "text": f"[{m.status}] {m.topic} ({m.subject}): {m.reasoning}",
                    "kind": "detail",
                    "saidAt": m.last_seen_at.isoformat(),
                    "sourceTitle": m.subject,
                }
            )
    return {
        "mode": "local",
        "spaceId": space_id_for(student.id),
        "question": query,
        "answer": None,
        "message": (
            "Geniffy API key is not configured in this server process. Showing matching notes from the local LockIN database."
        ),
        "why": "local_fallback",
        "citations": [],
        "matches": matches[:6],
        "savedMatches": [],
    }


@router.post("/student/memories/context")
def get_question_memory_context(
    payload: MemoryContextInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Fetch targeted Geniffy memory context for an active Quick Check question."""
    if is_geniffy_enabled():
        try:
            return recall_question_context(student.id, payload.subject, payload.topic, payload.prompt)
        except (GeniffyError, OSError, ValueError, KeyError, TypeError):
            pass

    rows = (
        db.query(LearningMemory)
        .filter(
            LearningMemory.student_id == student.id,
            LearningMemory.subject == payload.subject,
            LearningMemory.status == "active",
        )
        .all()
    )
    hints = [
        {"id": m.id, "text": f"{m.topic}: {m.reasoning}", "saidAt": m.last_seen_at.isoformat()}
        for m in rows
        if m.topic.lower() in payload.topic.lower() or m.prompt.lower() == payload.prompt.lower()
    ]
    return {
        "mode": "local",
        "found": bool(hints),
        "context": hints[0]["text"] if hints else "",
        "memories": hints[:3],
    }


def _local_concept_graph(db: Session, student: StudentAccount) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    rows = db.query(LearningMemory).filter(LearningMemory.student_id == student.id).all()
    subjects = list(dict.fromkeys([*(student.subjects or []), *(r.subject for r in rows)]))
    nodes: list[dict[str, Any]] = [
        {"id": "student-hub", "label": f"{student.level} Plan", "kind": "focus", "detail": f"{student.level} · {student.goal} min/day"}
    ]
    edges: list[dict[str, str]] = []
    seen_subjects: set[str] = set()
    for subj in subjects[:8]:
        sid = f"subj:{subj}"
        if sid not in seen_subjects:
            seen_subjects.add(sid)
            nodes.append({"id": sid, "label": subj, "kind": "subject", "detail": "Active subject" if subj == student.subject else "Enrolled subject"})
            edges.append({"source": "student-hub", "target": sid})
    for mem in rows[:14]:
        nid = f"mem:{mem.id}"
        nodes.append(
            {
                "id": nid,
                "label": mem.topic,
                "kind": "mastered" if mem.status == "mastered" else "gap",
                "subject": mem.subject,
                "streak": mem.correct_streak,
                "detail": mem.reasoning,
            }
        )
        edges.append({"source": f"subj:{mem.subject}", "target": nid})
    return nodes, edges


@router.get("/student/memories/graph")
def get_student_memory_graph(
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Return both structured LockIN concept graph and live Geniffy graph/health diagnostics."""
    concept_nodes, concept_edges = _local_concept_graph(db, student)
    geniffy_graph: dict[str, Any] = {"nodes": [], "edges": []}
    memory_health: dict[str, Any] = {}
    if is_geniffy_enabled():
        try:
            remote = get_memory_graph(student.id)
            geniffy_graph = remote.get("graph") or geniffy_graph
            memory_health = remote.get("health") or memory_health
        except (GeniffyError, OSError, ValueError, KeyError, TypeError):
            pass
    return {
        "spaceId": space_id_for(student.id),
        "enabled": is_geniffy_enabled(),
        "conceptNodes": concept_nodes,
        "conceptEdges": concept_edges,
        "geniffyGraph": geniffy_graph,
        "memoryHealth": memory_health,
    }


@router.get("/student/memories/export")
def export_student_memories(
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Downloadable JSON portability snapshot of the student's LockIN profile and Geniffy memories."""
    payload = _workspace_payload(db, student)
    return {
        "exportedAt": utcnow().isoformat(),
        "app": "LockIN by PARALLAX",
        "geniffySpaceId": space_id_for(student.id),
        "profile": payload["profile"],
        "memories": payload["memories"],
        "storage": payload["storage"],
    }


@router.get("/student/syllabus")
def get_subject_syllabus(
    subject: str | None = None,
    level: str | None = None,
    student: StudentAccount = Depends(require_student),
):
    """Return full ordered syllabus chapters and progress for any subject."""
    target_subject = (subject or student.subject).strip()
    return _subject_syllabus_summary(student, target_subject, level)


@router.put("/student/active-topic")
def set_active_topic(
    payload: ActiveTopicInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    lvl = payload.level if payload.level in CLASS_LEVELS else student.level
    subject = clean_required(payload.subject, "Subject", 80)
    topic = clean_required(payload.topic, "Topic", 200)
    subjects = list(student.subjects or [])
    if subject not in subjects:
        subjects.append(subject)
        student.subjects = subjects
    student.subject = subject
    active_map = dict(student.active_topics or {})
    active_map[f"{lvl}|{subject}"] = topic
    student.active_topics = active_map
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    lesson = lesson_for(student.level, student.subject, student.custom_lessons)
    geniffy_status = _hydrate_and_brief_geniffy(db, student, topic or lesson["title"])
    return _workspace_payload(db, student, geniffy_status)


@router.put("/student/topic-progress")
def update_topic_progress(
    payload: TopicProgressInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    lvl = payload.level if payload.level in CLASS_LEVELS else student.level
    subject = clean_required(payload.subject, "Subject", 80)
    topic = clean_required(payload.topic, "Topic", 200)
    key = f"{lvl}|{subject}"
    completed_map = dict(student.completed_topics or {})
    current = list(completed_map.get(key) or [])
    if payload.completed and topic not in current:
        current.append(topic)
    elif not payload.completed and topic in current:
        current.remove(topic)
    completed_map[key] = current
    student.completed_topics = completed_map
    student.updated_at = utcnow()
    db.commit()
    db.refresh(student)
    return _workspace_payload(db, student)


@router.post("/student/tests/generate")
def generate_live_topic_test(
    payload: GenerateTestInput,
    student: StudentAccount = Depends(require_student),
    db: Session = Depends(get_db),
):
    """Generate a live 15-question Easy / Moderate / Hard MCQ test grounded in Google Search via Gemini."""
    lvl = payload.level if payload.level in CLASS_LEVELS else student.level
    subject = clean_required(payload.subject, "Subject", 80)
    topic = clean_required(payload.topic, "Topic", 200)
    lang_mode = normalize_lang_mode(payload.languageMode or student.language)
    if not is_gemini_enabled():
        raise HTTPException(
            503,
            "GEMINI_API_KEY is not set in .env yet. Add a free key from Google AI Studio "
            "(https://aistudio.google.com/apikey) to generate live Google-grounded 15-question tests "
            "at Easy, Moderate, or Hard difficulty — LockIN does not substitute saved demo questions.",
        )
    excerpt = _student_syllabus_excerpt(db, student.id, subject)
    try:
        return generate_15_question_test(
            level=lvl,
            subject=subject,
            topic=topic,
            difficulty=payload.difficulty,
            syllabus_excerpt=excerpt,
            language_mode=lang_mode,
            question_count=15,
        )
    except RuntimeError as exc:
        raise HTTPException(502, str(exc)) from None
