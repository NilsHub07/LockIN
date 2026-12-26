"""Dual-mode tutoring engine for LockIN: live Gemini (gemini-helium) + rich local fallbacks."""

from __future__ import annotations

import json
import os
import random
import re
from typing import Any
from uuid import uuid4

LANG_MODES = {"English", "Bengali", "Banglish"}
DEFAULT_MODEL = "gemini-helium"

_CLIENT_CACHE: dict[str, Any] = {}


def normalize_lang_mode(mode: str | None) -> str:
    val = (mode or "English").strip()
    if val in ("Bengali", "বাংলা", "bn"):
        return "Bengali"
    if val.lower() == "banglish":
        return "Banglish"
    return "English"


def is_gemini_enabled() -> bool:
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    return bool(key) and not key.startswith("your_")


def _gemini_client():
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key or key.startswith("your_"):
        return None
    cached = _CLIENT_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        from google import genai

        client = genai.Client(api_key=key)
        _CLIENT_CACHE.clear()
        _CLIENT_CACHE[key] = client
        return client
    except Exception:
        return None


def _parse_json_text(raw: str | None) -> dict[str, Any] | None:
    if not raw:
        return None
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text).strip()
    try:
        data = json.loads(text)
        return data if isinstance(data, dict) else None
    except ValueError:
        match = re.search(r"\{.*\}", text, re.S)
        if not match:
            return None
        try:
            data = json.loads(match.group(0))
            return data if isinstance(data, dict) else None
        except ValueError:
            return None


def _call_gemini_json(system_instruction: str, prompt: str, schema: dict[str, Any]) -> dict[str, Any] | None:
    client = _gemini_client()
    if client is None:
        return None
    try:
        interaction = client.interactions.create(
            model=os.environ.get("LOCKIN_GEMINI_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL,
            system_instruction=system_instruction,
            input=prompt,
            response_format={"type": "text", "mime_type": "application/json", "schema": schema},
            store=False,
        )
        return _parse_json_text(getattr(interaction, "output_text", None))
    except Exception:
        return None


def _lang_instruction(lang_mode: str) -> str:
    if lang_mode == "Bengali":
        return "Write every explanation, reply, tip, and question strictly in natural, warm, student-friendly Bengali (বাংলা script). Keep math symbols/numbers crisp."
    if lang_mode == "Banglish":
        return "Write every explanation, reply, tip, and question in natural, warm Banglish (conversational Bengali written in English letters, like a friendly mentor in Kolkata). Keep math symbols crisp."
    return "Write in warm, concise, natural English like a calm human tutor speaking directly to a student."


# ---------- 1. Misconception Diagnosis + Conversational Reply ----------

def _infer_local_trap(topic: str, prompt: str, chosen: str, correct: str, reasoning: str) -> str:
    blob = f"{topic} {prompt} {chosen} {correct} {reasoning}".lower()
    if "unsure" in blob or "not sure" in blob or "guess" in blob:
        return f"Guessed without a firm rule on {topic}"
    if any(k in blob for k in ("top and bottom", "numerator", "denominator", "added both", "1/4 + 2/4", "1/2 + 1/3")):
        return "Added numerators and denominators separately instead of keeping a common denominator"
    if any(k in blob for k in ("bracket", "zero", "= 0", "zero product", "root")):
        return "Flipped or missed sign when setting a factor bracket equal to zero"
    if any(k in blob for k in ("factor", "multiply", "x²", "x^2", "quadratic", "minus", "negative", "sign", "−", "-")):
        return "Matched the sum or magnitude while missing the positive/negative sign rule"
    if any(k in blob for k in ("divide", "multiply", "both sides", "transpose", "undo")):
        return "Applied the wrong inverse operation while isolating the variable"
    if any(k in blob for k in ("%", "percent", "ratio")):
        return "Confused percentage/ratio base or swapped ratio term order"
    return f"Conceptual slip on {topic}: confused {chosen or 'option'} with {correct}"


def _local_tutor_reply(
    lang_mode: str,
    correct_flag: bool,
    topic: str,
    chosen: str,
    correct: str,
    explanation: str,
    reasoning: str,
    trap: str,
    geniffy_briefing: str,
) -> tuple[str, str]:
    has_history = bool(geniffy_briefing and len(geniffy_briefing.strip()) > 12)
    short_reason = (reasoning or "").strip()[:140]
    if correct_flag:
        if lang_mode == "Bengali":
            reply = f"দারুণ হয়েছে! তুমি {correct} একদম ঠিক ধরেছ।"
            if short_reason:
                reply += f" তোমার যুক্তি (“{short_reason}”) সঠিক ছিল।"
            tip = f"পরের বার আরেকবার ঠিক করলেই {topic} পুরোপুরি লক-ইন হয়ে যাবে!"
            return reply, tip
        if lang_mode == "Banglish":
            reply = f"Darun hoyeche! Tumi {correct} ekdom thik dhorecho."
            if short_reason:
                reply += f" Tomar logic (“{short_reason}”) ekdom spot-on chilo."
            tip = f"Arekbar thik korlei {topic} 2/2 mastered hoye jabe!"
            return reply, tip
        reply = f"Spot on — {correct} is right."
        if short_reason:
            reply += f" I like how you reasoned: “{short_reason}”."
        tip = explanation or f"Keep that exact check in mind on the next review of {topic}."
        return reply, tip

    if lang_mode == "Bengali":
        echo = f"তুমি বলেছিলে “{short_reason}” — " if short_reason else ""
        mem_note = "আগের নোটের সাথে মিলিয়ে দেখলাম, " if has_history else ""
        reply = f"{echo}খুব কাছাকাছি গিয়েছিলে! {mem_note}এখানে {chosen} নয়, সঠিক উত্তর হলো {correct}। {explanation}"
        tip = f"মনে রেখো: {trap}"
        return reply, tip

    if lang_mode == "Banglish":
        echo = f"Tumi bolechile “{short_reason}” — " if short_reason else ""
        mem_note = "Tomar ager Geniffy note dekhe bollam, " if has_history else ""
        reply = f"{echo}Bhalo try chilo! {mem_note}ekhane {chosen} noy, sothik answer hobe {correct}. {explanation}"
        tip = f"Next bar kheyal rakhbe: {trap}"
        return reply, tip

    echo = f"You said “{short_reason}” — I can see why {chosen} felt tempting. " if short_reason else f"Choosing {chosen} is a really common slip here. "
    mem_note = "Looking at your past study memory too, this same pattern popped up before. " if has_history else ""
    reply = f"{echo}{mem_note}The key shift to {correct}: {explanation}"
    tip = f"Trap to watch next time: {trap}"
    return reply, tip


def diagnose_and_reply(
    *,
    student_name: str,
    level: str,
    subject: str,
    topic: str,
    prompt: str,
    chosen_answer: str,
    correct_answer: str,
    explanation: str,
    reasoning: str,
    correct: bool,
    geniffy_briefing: str = "",
    language_mode: str = "English",
) -> dict[str, Any]:
    lang_mode = normalize_lang_mode(language_mode)
    trap = "" if correct else _infer_local_trap(topic, prompt, chosen_answer, correct_answer, reasoning)
    schema = {
        "type": "object",
        "properties": {
            "reply": {"type": "string"},
            "tip": {"type": "string"},
            "diagnosedTrap": {"type": "string"},
        },
        "required": ["reply", "tip", "diagnosedTrap"],
    }
    sys_msg = (
        "You are LockIN, a warm, human 1-on-1 study tutor. Reply directly to the student's actual reasoning—never sound generic or robotic. "
        f"{_lang_instruction(lang_mode)} "
        "CRITICAL: `diagnosedTrap` must be a short, GENERALIZED, ANONYMIZED misconception label (<= 14 words, English, NO student name and NO raw quote) so teachers can see classwide thinking patterns safely. If the student answered correctly, set `diagnosedTrap` to an empty string."
    )
    user_msg = (
        f"Level: {level} | Subject: {subject} | Topic: {topic}\n"
        f"Question: {prompt}\n"
        f"Student answered: {chosen_answer} ({'CORRECT' if correct else 'WRONG'})\n"
        f"Correct answer: {correct_answer}\n"
        f"Reference explanation: {explanation}\n"
        f"Student's actual words: {reasoning or '(did not explain)'}\n"
        f"Geniffy cross-session memory briefing: {geniffy_briefing[:1200] if geniffy_briefing else '(no prior memories yet)'}\n"
        "Respond directly to what they actually thought, referencing past Geniffy memory ONLY if relevant, and give one crisp takeaway tip."
    )
    remote = _call_gemini_json(sys_msg, user_msg, schema)
    if remote and remote.get("reply"):
        cleaned_trap = "" if correct else str(remote.get("diagnosedTrap") or trap).strip()[:220]
        if student_name:
            cleaned_trap = cleaned_trap.replace(student_name, "student")
        return {
            "mode": "gemini",
            "languageMode": lang_mode,
            "reply": str(remote["reply"]).strip(),
            "tip": str(remote.get("tip") or "").strip(),
            "diagnosedTrap": cleaned_trap,
            "usedGeniffy": bool(geniffy_briefing.strip()),
        }

    reply, tip = _local_tutor_reply(
        lang_mode, correct, topic, chosen_answer, correct_answer, explanation, reasoning, trap, geniffy_briefing
    )
    return {
        "mode": "local",
        "languageMode": lang_mode,
        "reply": reply,
        "tip": tip,
        "diagnosedTrap": trap[:220],
        "usedGeniffy": bool(geniffy_briefing.strip()),
    }


# ---------- 2. Fresh Variant Question Generator ----------

def _shuffle_options(correct_text: str, d1: str, d2: str) -> tuple[list[str], int]:
    unique = [correct_text]
    for cand in (d1, d2):
        if cand not in unique:
            unique.append(cand)
    while len(unique) < 3:
        unique.append(f"{correct_text} (check sign)")
    random.shuffle(unique)
    return unique, unique.index(correct_text)


def _local_variant(topic: str, prompt: str, options: list[str], correct_answer: str, explain: str, lang_mode: str) -> dict[str, Any]:
    low = f"{topic} {prompt}".lower()
    # Parametric variants for common Math topics so retry NEVER repeats the same MCQ
    if "factor" in low and ("x²" in low or "x^2" in low or "quadratic" in low):
        cases = [
            ("x² − x − 12", "3 and −4", "−3 and 4", "−3 and −4", "3 × (−4) = −12 and 3 + (−4) = −1."),
            ("x² + 2x − 15", "5 and −3", "−5 and 3", "5 and 3", "5 × (−3) = −15 and 5 + (−3) = 2."),
            ("x² − 7x + 12", "−3 and −4", "3 and 4", "−6 and −2", "(−3) × (−4) = 12 and (−3) + (−4) = −7."),
            ("x² + x − 20", "5 and −4", "−5 and 4", "4 and 5", "5 × (−4) = −20 and 5 + (−4) = 1."),
        ]
        chosen = random.choice([c for c in cases if c[0] not in prompt] or cases)
        opts, ans = _shuffle_options(chosen[1], chosen[2], chosen[3])
        if lang_mode == "Bengali":
            vprompt = f"নতুন প্র্যাকটিস: {chosen[0]} উৎপাদকে বিশ্লেষণ করতে কোন জোড়া সংখ্যা নেবে?"
            vexp = f"{chosen[4]} তাই গুণফল আর যোগফলের চিহ্ন দুটোই মেলাও।"
        elif lang_mode == "Banglish":
            vprompt = f"Notun variant: {chosen[0]} factor korte kon pair ta thik?"
            vexp = f"{chosen[4]} Tai product r sum-er sign dutoi check koro."
        else:
            vprompt = f"Fresh variant: Which pair of numbers factors {chosen[0]}?"
            vexp = chosen[4]
        return {"id": f"var-{uuid4().hex[:8]}", "topic": topic, "prompt": vprompt, "options": opts, "answer": ans, "explain": vexp, "isVariant": True, "source": "local"}

    if "= 0" in low and "(" in prompt:
        cases = [
            ("(x − 5)(x + 2) = 0", "x = 5 or x = −2", "x = −5 or x = 2", "x = 5 or x = 2", "Set each bracket to zero: x − 5 = 0 ⇒ 5, x + 2 = 0 ⇒ −2."),
            ("(x + 6)(x − 3) = 0", "x = −6 or x = 3", "x = 6 or x = −3", "x = 6 or x = 3", "Each root flips the sign inside its bracket."),
            ("(x − 7)(x + 4) = 0", "x = 7 or x = −4", "x = −7 or x = 4", "x = 7 or x = 4", "Solve x − 7 = 0 and x + 4 = 0 separately."),
        ]
        chosen = random.choice([c for c in cases if c[0] not in prompt] or cases)
        opts, ans = _shuffle_options(chosen[1], chosen[2], chosen[3])
        vprompt = (
            f"নতুন প্রশ্ন: সমাধান করো {chosen[0]}" if lang_mode == "Bengali"
            else f"Notun variant: Solve {chosen[0]}" if lang_mode == "Banglish"
            else f"Fresh variant: Solve {chosen[0]}"
        )
        return {"id": f"var-{uuid4().hex[:8]}", "topic": topic, "prompt": vprompt, "options": opts, "answer": ans, "explain": chosen[4], "isVariant": True, "source": "local"}

    if "fraction" in low or "/" in prompt:
        cases = [
            ("2/5 + 1/5", "3/5", "3/10", "2/10", "Keep denominator 5 and add numerators: 2 + 1 = 3."),
            ("3/7 + 2/7", "5/7", "5/14", "6/7", "Common denominator stays 7; add 3 + 2."),
            ("1/6 + 4/6", "5/6", "5/12", "4/12", "Denominators already match, so add tops only."),
        ]
        chosen = random.choice([c for c in cases if c[0] not in prompt] or cases)
        opts, ans = _shuffle_options(chosen[1], chosen[2], chosen[3])
        vprompt = (
            f"নতুন প্রশ্ন: {chosen[0]} এর মান কত?" if lang_mode == "Bengali"
            else f"Notun variant: {chosen[0]} koto hobe?" if lang_mode == "Banglish"
            else f"Fresh variant: What is {chosen[0]}?"
        )
        return {"id": f"var-{uuid4().hex[:8]}", "topic": topic, "prompt": vprompt, "options": opts, "answer": ans, "explain": chosen[4], "isVariant": True, "source": "local"}

    if "linear" in low or re.search(r"\d*x\s*[+−-]", prompt):
        cases = [
            ("2x + 3 = 15", "x = 6", "x = 9", "x = 5", "Subtract 3 from both sides (2x = 12), then divide by 2."),
            ("3x − 5 = 16", "x = 7", "x = 4", "x = 21", "Add 5 to both sides (3x = 21), then divide by 3."),
            ("4x + 2 = 18", "x = 4", "x = 5", "x = 16", "Undo +2 first, then divide 16 by 4."),
        ]
        chosen = random.choice([c for c in cases if c[0] not in prompt] or cases)
        opts, ans = _shuffle_options(chosen[1], chosen[2], chosen[3])
        vprompt = (
            f"নতুন প্রশ্ন: সমাধান করো {chosen[0]}" if lang_mode == "Bengali"
            else f"Notun variant: Solve {chosen[0]}" if lang_mode == "Banglish"
            else f"Fresh variant: Solve {chosen[0]}"
        )
        return {"id": f"var-{uuid4().hex[:8]}", "topic": topic, "prompt": vprompt, "options": opts, "answer": ans, "explain": chosen[4], "isVariant": True, "source": "local"}

    if "%" in prompt or "percent" in low:
        cases = [
            ("20% of 150", "30", "25", "45", "10% of 150 is 15, so 20% is 30."),
            ("25% of 120", "30", "40", "24", "One quarter of 120 is 30."),
            ("15% of 200", "30", "15", "40", "10% is 20 and 5% is 10, so 15% = 30."),
        ]
        chosen = random.choice([c for c in cases if c[0] not in prompt] or cases)
        opts, ans = _shuffle_options(chosen[1], chosen[2], chosen[3])
        return {"id": f"var-{uuid4().hex[:8]}", "topic": topic, "prompt": f"Fresh variant: What is {chosen[0]}?", "options": opts, "answer": ans, "explain": chosen[4], "isVariant": True, "source": "local"}

    # Generic shuffled reframe so non-math concepts never show identical choice positions
    wrong = [opt for opt in options if opt != correct_answer]
    opts, ans = _shuffle_options(correct_answer, wrong[0] if wrong else "None of these", wrong[1] if len(wrong) > 1 else "Not enough info")
    if lang_mode == "Bengali":
        vprompt = f"পুনরায় যাচাই ({topic}): {prompt}"
    elif lang_mode == "Banglish":
        vprompt = f"Abar check ({topic}): {prompt}"
    else:
        vprompt = f"Quick retry ({topic} · shuffled): {prompt}"
    return {"id": f"var-{uuid4().hex[:8]}", "topic": topic, "prompt": vprompt, "options": opts, "answer": ans, "explain": explain or "Apply the core rule step by step.", "isVariant": True, "source": "local"}


def generate_variant_question(
    *,
    level: str,
    subject: str,
    topic: str,
    original_prompt: str,
    original_options: list[str],
    correct_answer: str,
    explain: str = "",
    diagnosed_trap: str = "",
    geniffy_briefing: str = "",
    syllabus_excerpt: str = "",
    language_mode: str = "English",
) -> dict[str, Any]:
    lang_mode = normalize_lang_mode(language_mode)
    schema = {
        "type": "object",
        "properties": {
            "prompt": {"type": "string"},
            "options": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 3},
            "answer": {"type": "integer"},
            "explain": {"type": "string"},
        },
        "required": ["prompt", "options", "answer", "explain"],
    }
    sys_msg = (
        "You generate a BRAND-NEW multiple-choice variant question testing the exact same concept and student thinking trap, "
        "with DIFFERENT numbers, scenario, or phrasing so the student cannot memorize the previous letter. "
        "Give exactly 3 distinct options and 0-based `answer` index. "
        f"{_lang_instruction(lang_mode)}"
    )
    user_msg = (
        f"Level: {level} | Subject: {subject} | Topic: {topic}\n"
        f"Previous question (DO NOT repeat): {original_prompt}\n"
        f"Thinking trap to target: {diagnosed_trap or 'careless error on this topic'}\n"
        f"Geniffy memory context: {geniffy_briefing[:800]}\n"
        f"Teacher syllabus excerpt (if any): {syllabus_excerpt[:800]}"
    )
    remote = _call_gemini_json(sys_msg, user_msg, schema)
    if remote and isinstance(remote.get("options"), list) and len(remote["options"]) == 3:
        opts = [str(o).strip() for o in remote["options"]]
        ans = int(remote.get("answer", 0))
        if 0 <= ans < 3 and len(set(o.lower() for o in opts)) == 3 and str(remote.get("prompt", "")).strip():
            return {
                "id": f"var-{uuid4().hex[:8]}",
                "topic": topic,
                "prompt": str(remote["prompt"]).strip(),
                "options": opts,
                "answer": ans,
                "explain": str(remote.get("explain") or explain).strip(),
                "isVariant": True,
                "source": "gemini",
                "languageMode": lang_mode,
            }

    local = _local_variant(topic, original_prompt, original_options, correct_answer, explain, lang_mode)
    local["languageMode"] = lang_mode
    return local


# ---------- 3. Localize Check-In Questions (English / Bengali / Banglish) ----------

_BN_STARTERS = {
    "factor-signs": ("x² + x − 6 উৎপাদকে বিশ্লেষণ করতে কোন দুটি সংখ্যা নেবে?", "−২ × ৩ = −৬ এবং −২ + ৩ = ১।"),
    "zero-product": ("সমাধান করো (x − 4)(x + 1) = 0।", "প্রতিটি বন্ধনী আলাদাভাবে শূন্যের সমান ধরো: x − 4 = 0 অথবা x + 1 = 0।"),
    "negative-sum": ("x² − 5x + 6 এর সঠিক উৎপাদক রূপ কোনটি?", "−2 এবং −3 এর গুণফল 6 এবং যোগফল −5।"),
}
_BANGLISH_STARTERS = {
    "factor-signs": ("x² + x − 6 factor korte kon duita number nebe?", "−2 × 3 = −6 ar −2 + 3 = 1 — sign dutoi check korte hobe!"),
    "zero-product": ("Solve koro: (x − 4)(x + 1) = 0", "Protekta bracket alada kore 0 dhoro: x − 4 = 0 ba x + 1 = 0."),
    "negative-sum": ("x² − 5x + 6 er sothik factorisation konta?", "−2 ar −3 multiply korle +6 ar add korle −5 hoy."),
}


def localize_questions(questions: list[dict[str, Any]], language_mode: str) -> tuple[list[dict[str, Any]], str]:
    lang_mode = normalize_lang_mode(language_mode)
    if lang_mode == "English" or not questions:
        return questions, "local"

    schema = {
        "type": "object",
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "string"},
                        "prompt": {"type": "string"},
                        "explain": {"type": "string"},
                    },
                    "required": ["id", "prompt", "explain"],
                },
            }
        },
        "required": ["items"],
    }
    sys_msg = (
        f"Adapt these quiz prompts and explanations naturally without changing their math/facts or options. {_lang_instruction(lang_mode)}"
    )
    compact = [{"id": q["id"], "prompt": q["prompt"], "explain": q.get("explain", "")} for q in questions[:6]]
    remote = _call_gemini_json(sys_msg, json.dumps(compact, ensure_ascii=False), schema)
    if remote and isinstance(remote.get("items"), list):
        by_id = {str(it.get("id")): it for it in remote["items"]}
        out = []
        for q in questions:
            hit = by_id.get(str(q["id"]))
            if hit and hit.get("prompt"):
                out.append({**q, "prompt": str(hit["prompt"]).strip(), "explain": str(hit.get("explain") or q.get("explain", "")).strip()})
            else:
                out.append(q)
        return out, "gemini"

    table = _BN_STARTERS if lang_mode == "Bengali" else _BANGLISH_STARTERS
    out = []
    for q in questions:
        qid = str(q.get("id", ""))
        if qid in table:
            out.append({**q, "prompt": table[qid][0], "explain": table[qid][1]})
        elif lang_mode == "Bengali":
            out.append({**q, "prompt": f"প্রশ্ন: {q['prompt']}", "explain": q.get("explain", "")})
        else:
            out.append({**q, "prompt": f"Question: {q['prompt']}", "explain": q.get("explain", "")})
    return out, "local"


# ---------- 4. Teacher Warm-Up Plan & Syllabus MCQ Drafting ----------

def build_warmup_plan(
    classroom: dict[str, Any],
    thinking_mistakes: list[dict[str, Any]],
    syllabus_excerpt: str = "",
) -> dict[str, Any]:
    if not thinking_mistakes and not syllabus_excerpt:
        return {
            "title": f"Quick check-in for {classroom.get('subject', 'class')}",
            "durationMinutes": 5,
            "steps": [
                "Ask students to recall one rule from last class in their own words.",
                "Solve one guided example together before opening today's Quick Check.",
            ],
            "checkPrompt": "Which step felt easiest, and where did you pause?",
            "mode": "local",
        }
    top = thinking_mistakes[0] if thinking_mistakes else None
    schema = {
        "type": "object",
        "properties": {
            "title": {"type": "string"},
            "steps": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 4},
            "checkPrompt": {"type": "string"},
        },
        "required": ["title", "steps", "checkPrompt"],
    }
    sys_msg = (
        "Create a crisp 5-minute classroom warm-up plan based strictly on ANONYMIZED thinking mistakes and the shared syllabus. "
        "Never include student names or guesses about individuals."
    )
    user_msg = (
        f"Class: {classroom.get('level')} {classroom.get('subject')}\n"
        f"Anonymized thinking traps: {json.dumps(thinking_mistakes[:5], ensure_ascii=False)}\n"
        f"Shared syllabus notes: {syllabus_excerpt[:1500]}"
    )
    remote = _call_gemini_json(sys_msg, user_msg, schema)
    if remote and remote.get("steps"):
        return {
            "title": str(remote.get("title") or "5-minute warm-up").strip(),
            "durationMinutes": 5,
            "steps": [str(s).strip() for s in remote["steps"][:4]],
            "checkPrompt": str(remote.get("checkPrompt") or "").strip(),
            "mode": "gemini",
        }

    focus = top["trap"] if top else f"core ideas in {classroom.get('subject', 'this chapter')}"
    topic_label = top["topic"] if top else classroom.get("subject", "this chapter")
    steps = [
        f"0–1 min: Put one contrasting example of {topic_label} on the board without revealing the answer.",
        f"1–3 min: Address the top anonymized slip directly — {focus}.",
        "3–5 min: Pair students to explain their reasoning out loud on one fresh variant before voting.",
    ]
    if syllabus_excerpt:
        snippet = syllabus_excerpt.replace("\n", " ")[:110].strip()
        steps.append(f"Tie back to your uploaded syllabus note: “{snippet}…”")
    return {
        "title": f"5-min warm-up: {topic_label}",
        "durationMinutes": 5,
        "steps": steps,
        "checkPrompt": f"Before solving {topic_label}, what single sign or rule check stops the slip?",
        "mode": "local",
    }


def _extract_grounding_sources(interaction: Any) -> list[dict[str, str]]:
    """Extract deduplicated Google Search url_citation annotations from an Interaction response."""
    seen: set[str] = set()
    sources: list[dict[str, str]] = []
    for step in getattr(interaction, "steps", None) or []:
        if getattr(step, "type", None) != "model_output":
            continue
        for block in getattr(step, "content", None) or []:
            for ann in getattr(block, "annotations", None) or []:
                url = str(getattr(ann, "url", "") or "").strip()
                if not url or url in seen:
                    continue
                seen.add(url)
                sources.append({
                    "title": str(getattr(ann, "title", "") or url).strip()[:120],
                    "url": url,
                })
                if len(sources) >= 6:
                    return sources
    return sources


def generate_15_question_test(
    *,
    level: str,
    subject: str,
    topic: str,
    difficulty: str = "Moderate",
    syllabus_excerpt: str = "",
    language_mode: str = "English",
    question_count: int = 15,
) -> dict[str, Any]:
    """Generate 15 fresh, Google-Search-grounded MCQs at Easy / Moderate / Hard difficulty using Gemini."""
    client = _gemini_client()
    if client is None:
        raise RuntimeError(
            "GEMINI_API_KEY is not configured in .env yet. Add a free Gemini API key from "
            "https://aistudio.google.com/apikey to generate live Google-grounded 15-question tests "
            "(no hardcoded demo questions are served)."
        )

    diff = difficulty.strip().capitalize()
    if diff not in ("Easy", "Moderate", "Hard"):
        diff = "Moderate"
    lang_mode = normalize_lang_mode(language_mode)
    target_count = max(5, min(15, int(question_count or 15)))

    diff_guide = {
        "Easy": "Direct foundational definitions, recall, and 1-step textbook applications suitable for first-time revision.",
        "Moderate": "Conceptual understanding, 2-step problem solving, and common exam distractors that test careful reasoning.",
        "Hard": "Multi-step reasoning, edge cases, analytical comparisons, and tricky board-exam style questions.",
    }[diff]

    schema = {
        "type": "object",
        "properties": {
            "questions": {
                "type": "array",
                "minItems": target_count,
                "maxItems": target_count,
                "items": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string"},
                        "options": {"type": "array", "items": {"type": "string"}, "minItems": 4, "maxItems": 4},
                        "answer": {"type": "integer"},
                        "explain": {"type": "string"},
                    },
                    "required": ["prompt", "options", "answer", "explain"],
                },
            }
        },
        "required": ["questions"],
    }

    sys_msg = (
        f"You are an expert Indian school exam question setter ({level}, NCERT/CBSE/WBBSE curriculum standards). "
        "Use Google Search grounding to verify facts, formulas, dates, grammar rules, and standard textbook syllabus accuracy. "
        f"Generate EXACTLY {target_count} unique, completely distinct multiple-choice questions on the requested topic. "
        "Every question must have 4 plausible, distinct options, a verified 0-based `answer` index (0, 1, 2, or 3), "
        "and a concise, crystal-clear explanation. Vary answer positions across 0-3. "
        f"Difficulty level: {diff} — {diff_guide} "
        f"{_lang_instruction(lang_mode)}"
    )
    user_msg = (
        f"Class Level: {level}\n"
        f"Subject: {subject}\n"
        f"Topic / Chapter: {topic}\n"
        f"Difficulty: {diff}\n"
        f"Number of Questions: {target_count}\n"
        f"Teacher syllabus notes (if any): {syllabus_excerpt[:1400] or '(use standard curriculum syllabus verified via Google Search)'}\n"
        "Verify every answer carefully before returning the JSON."
    )

    model_name = os.environ.get("LOCKIN_GEMINI_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL
    try:
        interaction = client.interactions.create(
            model=model_name,
            system_instruction=sys_msg,
            input=user_msg,
            tools=[{"type": "google_search"}],
            response_format={"type": "text", "mime_type": "application/json", "schema": schema},
            store=False,
        )
    except Exception as exc:
        raise RuntimeError(f"Could not generate Google-grounded test right now ({exc}).") from None

    data = _parse_json_text(getattr(interaction, "output_text", None))
    raw_items = (data or {}).get("questions") if isinstance(data, dict) else None
    if not isinstance(raw_items, list) or not raw_items:
        raise RuntimeError("Gemini returned an unexpected format. Please try generating the test again.")

    cleaned: list[dict[str, Any]] = []
    seen_prompts: set[str] = set()
    for row in raw_items:
        prompt = str(row.get("prompt") or "").strip()
        opts = [str(o).strip() for o in (row.get("options") or [])]
        try:
            ans = int(row.get("answer", -1))
        except (TypeError, ValueError):
            continue
        if (
            not prompt
            or prompt.lower() in seen_prompts
            or len(opts) != 4
            or len({o.lower() for o in opts}) != 4
            or not (0 <= ans < 4)
        ):
            continue
        seen_prompts.add(prompt.lower())
        cleaned.append({
            "id": f"gtest-{uuid4().hex[:8]}",
            "topic": topic,
            "prompt": prompt,
            "options": opts,
            "answer": ans,
            "explain": str(row.get("explain") or "").strip(),
            "difficulty": diff,
            "isVariant": False,
            "source": "google_search_gemini",
            "languageMode": lang_mode,
        })
    if len(cleaned) < min(10, target_count):
        raise RuntimeError(f"Only {len(cleaned)} valid questions were returned. Please try again.")

    return {
        "title": f"{topic} ({diff} · {len(cleaned)}Q)"[:140],
        "level": level,
        "subject": subject,
        "topic": topic,
        "difficulty": diff,
        "languageMode": lang_mode,
        "count": len(cleaned),
        "groundedBy": "Google Search via Gemini",
        "sources": _extract_grounding_sources(interaction),
        "questions": cleaned[:target_count],
    }


def draft_questions_from_syllabus(classroom: dict[str, Any], title: str, content_text: str) -> tuple[list[dict[str, Any]], str]:
    clean = " ".join((content_text or "").split())[:3500]
    schema = {
        "type": "object",
        "properties": {
            "questions": {
                "type": "array",
                "minItems": 3,
                "maxItems": 3,
                "items": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string"},
                        "options": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 3},
                        "correct": {"type": "integer"},
                        "explain": {"type": "string"},
                    },
                    "required": ["prompt", "options", "correct", "explain"],
                },
            }
        },
        "required": ["questions"],
    }
    sys_msg = (
        "Generate 3 crisp, exam-relevant multiple-choice questions strictly grounded in the teacher's syllabus excerpt. "
        "Each question must have 3 distinct options and a 0-based `correct` index."
    )
    user_msg = f"Class: {classroom.get('level')} {classroom.get('subject')} | Chapter: {title}\nNotes:\n{clean}"
    remote = _call_gemini_json(sys_msg, user_msg, schema)
    if remote and isinstance(remote.get("questions"), list) and remote["questions"]:
        valid = []
        for q in remote["questions"][:3]:
            opts = [str(o).strip() for o in (q.get("options") or [])]
            idx = int(q.get("correct", 0))
            if len(opts) == 3 and 0 <= idx < 3 and len(set(o.lower() for o in opts)) == 3 and str(q.get("prompt", "")).strip():
                valid.append({"prompt": str(q["prompt"]).strip(), "options": opts, "correct": idx, "explain": str(q.get("explain") or "").strip()})
        if valid:
            return valid, "gemini"

    # Deterministic local extractor from key sentences in the uploaded syllabus
    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", content_text or "") if len(s.strip()) > 25]
    out = []
    for i in range(min(3, len(sentences))):
        sent = sentences[i][:160].rstrip(".")
        other_a = sentences[(i + 1) % len(sentences)][:90] if len(sentences) > 1 else "Skip the core rule and guess"
        other_b = sentences[(i + 2) % len(sentences)][:90] if len(sentences) > 2 else "Ignore units, signs, and conditions"
        opts = [sent[:110], f"Opposite of: {other_a}"[:110], other_b[:110]]
        if len(set(o.lower() for o in opts)) < 3:
            opts = [sent[:110], "None of the rules apply", "Only memorize the final number"]
        out.append({
            "prompt": f"From {title}: which statement matches the uploaded chapter notes?",
            "options": opts,
            "correct": 0,
            "explain": f"Grounded directly in your uploaded note: {sent}.",
        })
    if not out:
        out.append({
            "prompt": f"Key takeaway check for {title}: what should you verify first?",
            "options": ["Follow the chapter rule step by step", "Skip intermediate steps", "Guess from memory"],
            "correct": 0,
            "explain": f"Review the main rule inside {title} before answering.",
        })
    return out, "local"
