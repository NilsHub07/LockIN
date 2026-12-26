import { apiJson, escapeHtml, formatShortDate, greetingForNow, todayKey } from './api.js';

const params = new URLSearchParams(location.search);
if (params.get('view') === 'insights') {
  location.replace('teacher.html?view=insights');
}

const app = document.querySelector('#app');
const profileButton = document.querySelector('#profile-button');
const navButtons = [...document.querySelectorAll('button.nav-link[data-view]')];
const pageLinks = [...document.querySelectorAll('a.page-link, a.brand')];

let curriculum = {
  levels: ['Class 5', 'Class 6', 'Class 7', 'Class 8', 'Class 9', 'Class 10', 'Class 11', 'Class 12'],
  languages: ['English', 'Bengali', 'Hindi', 'Other'],
  subjectsByLevel: {},
};
let workspace = null;
let authMode = params.get('mode') === 'register' || params.get('setup') === '1' ? 'register' : 'login';
let activeView = 'today';
let focusTimer = null;
let focusInProgress = false;
let focusDuration = 15 * 60;
let secondsLeft = 15 * 60;
let paused = false;
let questionQueue = [];
let questionIndex = 0;
let correctCount = 0;
let checkKind = 'topic';
let editingProfile = false;
let editingLesson = false;
let editingMemoryId = null;
let addingMemory = false;
let memoryAskState = null;
let memoryGraphState = null;
let tutorLanguage = '';
let checkQuestions = [];
let progressTab = 'board';
let dangerState = null;
let speechRec = null;
let isListening = false;
let syllabusSubject = '';
let testSubject = '';
let testTopic = '';
let testDifficulty = 'Moderate';
let testCustomTopic = '';
let testGenStatus = '';
let testGenError = '';
let testGenerating = false;
let currentTestSources = [];
const subjectFocusMins = {};

function subjectTodayData(subject) {
  const day = workspace?.profile?.days?.[todayKey()] || {};
  const entry = day.bySubject?.[subject] || { seconds: 0, minutes: 0, sessions: 0 };
  const seconds = Number(entry.seconds ?? (entry.minutes || 0) * 60);
  return { seconds, minutes: Math.floor(seconds / 60), sessions: Number(entry.sessions || 0) };
}

function resolvedTutorLang() {
  if (tutorLanguage) return tutorLanguage;
  const profLang = workspace?.profile?.language || 'English';
  if (profLang === 'Bengali' || profLang === 'বাংলা') return 'Bengali';
  return 'English';
}

function stopSpeech() {
  isListening = false;
  if (speechRec) {
    try { speechRec.stop(); } catch { /* ignore */ }
    speechRec = null;
  }
}

function streakMeter(streak = 0, status = 'active') {
  const filled = status === 'mastered' ? 2 : Math.min(2, Math.max(0, Number(streak || 0)));
  const label = status === 'mastered' ? '2/2 mastered' : `${filled}/2 mastery`;
  return `<span class="streak-meter" title="Two straight correct recalls retire a remembered gap"><span class="streak-dot ${filled >= 1 ? 'filled' : ''}"></span><span class="streak-dot ${filled >= 2 ? 'filled' : ''}"></span><span>${label}</span></span>`;
}

function todayData() {
  const key = todayKey();
  const days = workspace?.profile?.days || {};
  const day = days[key] || { seconds: 0, minutes: 0, sessions: 0 };
  const seconds = Number(day.seconds ?? (day.minutes || 0) * 60);
  return { seconds, minutes: Math.floor(seconds / 60), sessions: Number(day.sessions || 0) };
}

function goalPercent() {
  const goal = Math.max(1, Number(workspace?.profile?.goal || 30));
  return Math.min(100, Math.round((todayData().minutes / goal) * 100));
}

function currentMemories() {
  const lesson = workspace?.lesson || { questions: [] };
  const ids = new Set(lesson.questions.map(q => q.id));
  const mem = workspace?.memories || { active: [], mastered: [] };
  return {
    active: mem.active.filter(m => ids.has(m.questionId) || (m.subject === lesson.subject && String(m.questionId).startsWith('note-'))),
    mastered: mem.mastered.filter(m => ids.has(m.questionId)),
    allActive: mem.active,
    allMastered: mem.mastered,
  };
}

function mergeGeniffyStatus(nextGeniffy) {
  if (!workspace || !nextGeniffy) return;
  workspace.storage ||= {};
  workspace.storage.geniffy = { ...(workspace.storage.geniffy || {}), ...nextGeniffy };
}

function updateStorageFooter() {
  const progEl = document.querySelector('#progress-storage-status');
  const memEl = document.querySelector('#memory-status');
  const retryBtn = document.querySelector('#retry-memory');
  if (!workspace) {
    progEl.textContent = 'Sign in to save your study progress.';
    memEl.textContent = 'Learning memory connects after sign-in.';
    retryBtn.hidden = true;
    return;
  }
  const dbName = workspace.storage?.database === 'postgresql' ? 'PostgreSQL database' : 'LockIN database';
  progEl.textContent = `Study plan and progress saved in ${dbName}.`;
  const gen = workspace.storage?.geniffy || {};
  if (!gen.enabled) {
    memEl.textContent = `Learning memory is saved in ${dbName} (set GENIFFY_API_KEY to enable live Geniffy cloud recall).`;
    retryBtn.hidden = true;
  } else if (gen.synced) {
    memEl.textContent = `Connected to Geniffy space ${gen.spaceId} · synced with ${dbName}.`;
    retryBtn.hidden = false;
    retryBtn.textContent = 'Refresh from Geniffy';
  } else {
    memEl.textContent = gen.error || `Geniffy sync pending; saved safely in ${dbName}.`;
    retryBtn.hidden = false;
    retryBtn.textContent = 'Retry Geniffy sync';
  }
}

function setNav(view) {
  if (activeView === 'focus' && view !== 'focus') {
    clearInterval(focusTimer);
    paused = true;
  }
  if (activeView === 'check' && view !== 'check') stopSpeech();
  activeView = view;
  const signedIn = Boolean(workspace);
  profileButton.hidden = !signedIn;
  navButtons.forEach(button => {
    const isMatch = button.dataset.view === view;
    button.classList.toggle('active', isMatch);
    if (isMatch) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
    button.disabled = !signedIn || view === 'focus';
  });
}

async function saveFocusDraft() {
  if (!workspace || !focusInProgress) return;
  const draft = {
    level: workspace.profile.level,
    subject: workspace.profile.subject,
    dateKey: todayKey(),
    secondsLeft,
    durationSeconds: focusDuration,
  };
  workspace.profile.focusDraft = draft;
  try {
    await apiJson('/api/student/focus-draft', { method: 'PUT', body: JSON.stringify(draft) });
  } catch {
    // Best-effort draft save.
  }
}

function hydrateFocusFromWorkspace() {
  const draft = workspace?.profile?.focusDraft;
  if (draft && draft.secondsLeft > 0) {
    focusInProgress = true;
    focusDuration = Number(draft.durationSeconds || 15 * 60);
    secondsLeft = Math.max(1, Math.min(focusDuration, Number(draft.secondsLeft)));
    paused = true;
  } else {
    focusInProgress = false;
    focusDuration = 15 * 60;
    secondsLeft = 15 * 60;
    paused = false;
  }
}

async function init() {
  try {
    const [curr, session] = await Promise.all([
      apiJson('/api/curriculum'),
      apiJson('/api/session'),
    ]);
    curriculum = curr;
    if (session.student) {
      workspace = await apiJson('/api/student/workspace');
      hydrateFocusFromWorkspace();
    } else {
      workspace = null;
    }
  } catch {
    workspace = null;
  }
  updateStorageFooter();
  render();
}

function renderSubjectPicker(containerId, selectedLevel, selectedSubjects, customSubjects = []) {
  const catalog = curriculum.subjectsByLevel[selectedLevel] || ['Mathematics', 'Science', 'English'];
  const allOptions = [...new Set([...catalog, ...selectedSubjects, ...customSubjects])];
  return `
    <div class="chip-group" id="${containerId}">
      ${allOptions.map(subj => `
        <label class="chip-choice">
          <input type="checkbox" name="subjects" value="${escapeHtml(subj)}" ${selectedSubjects.includes(subj) ? 'checked' : ''} />
          <span>${escapeHtml(subj)}</span>
        </label>
      `).join('')}
    </div>
  `;
}

function bindProfileFormSelectors(form, initialLevel, initialSubjects) {
  let currentLevel = initialLevel;
  let customSubjects = initialSubjects.filter(s => !(curriculum.subjectsByLevel[currentLevel] || []).includes(s));

  const getCheckedSubjects = () => [...form.querySelectorAll('input[name="subjects"]:checked')].map(el => el.value);

  const refreshSubjects = checked => {
    const holder = form.querySelector('#subject-chips-holder');
    holder.innerHTML = renderSubjectPicker('subject-chips', currentLevel, checked, customSubjects);
  };

  form.querySelectorAll('.level-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const checkedBefore = getCheckedSubjects();
      currentLevel = btn.dataset.level;
      form.elements.level.value = currentLevel;
      form.querySelectorAll('.level-chip').forEach(c => c.classList.toggle('active', c === btn));
      const available = curriculum.subjectsByLevel[currentLevel] || ['Mathematics', 'Science', 'English'];
      const kept = checkedBefore.filter(s => available.includes(s) || customSubjects.includes(s));
      refreshSubjects(kept.length ? kept : [available[0]]);
    });
  });

  form.querySelector('#add-custom-subject')?.addEventListener('click', () => {
    const input = form.querySelector('#custom-subject-input');
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    if (!customSubjects.includes(name)) customSubjects.push(name);
    const checked = getCheckedSubjects();
    if (!checked.includes(name)) checked.push(name);
    input.value = '';
    refreshSubjects(checked);
  });
}

function renderAuth() {
  setNav('today');
  const defaultLevel = 'Class 10';
  const defaultSubjects = ['Mathematics'];
  app.innerHTML = `
    <section class="setup-wrap">
      <p class="eyebrow">Student workspace</p>
      <h1>${authMode === 'register' ? 'Create your student profile.' : 'Sign in to LockIN.'}</h1>
      <p class="muted">Keep your daily study plan, focus sessions, and Geniffy learning memory in your own private account.</p>

      <div class="auth-tabs" role="tablist" aria-label="Student authentication mode">
        <button type="button" class="auth-tab ${authMode === 'login' ? 'active' : ''}" data-auth-tab="login">Sign In</button>
        <button type="button" class="auth-tab ${authMode === 'register' ? 'active' : ''}" data-auth-tab="register">Create Student Profile</button>
      </div>

      ${authMode === 'login' ? `
        <form id="student-login-form" class="card setup-form">
          <label>Email address<input name="email" type="email" required maxlength="160" placeholder="you@example.com" autocomplete="email" /></label>
          <label>Password<input name="password" type="password" required minlength="1" maxlength="128" placeholder="Enter your password" autocomplete="current-password" /></label>
          <p id="auth-error" class="form-error" role="alert"></p>
          <button class="primary" type="submit">Sign in <span aria-hidden="true">→</span></button>
        </form>
      ` : `
        <form id="student-register-form" class="card setup-form">
          <label>Your name<input name="name" required maxlength="80" placeholder="Enter your full name" autocomplete="name" /></label>
          <div class="form-columns" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px">
            <label>Email address<input name="email" type="email" required maxlength="160" placeholder="you@example.com" autocomplete="email" /></label>
            <label>Password (min 6 characters)<input name="password" type="password" required minlength="6" maxlength="128" placeholder="Choose a password" autocomplete="new-password" /></label>
          </div>

          <div>
            <p style="font-size:13px;font-weight:700;margin:0 0 8px">Class or exam level</p>
            <input type="hidden" name="level" value="${defaultLevel}" />
            <div class="chip-group">
              ${curriculum.levels.map(lvl => `<button type="button" class="chip level-chip ${lvl === defaultLevel ? 'active' : ''}" data-level="${escapeHtml(lvl)}">${escapeHtml(lvl)}</button>`).join('')}
            </div>
          </div>

          <div>
            <p style="font-size:13px;font-weight:700;margin:0 0 8px">Subjects being studied</p>
            <div id="subject-chips-holder">${renderSubjectPicker('subject-chips', defaultLevel, defaultSubjects)}</div>
            <div style="display:flex;gap:8px;margin-top:10px">
              <input id="custom-subject-input" type="text" maxlength="80" placeholder="Add another subject (optional)" />
              <button type="button" class="soft-button" id="add-custom-subject" style="flex-shrink:0">Add</button>
            </div>
          </div>

          <label>Preferred language
            <select name="language">
              ${curriculum.languages.map(lang => `<option value="${escapeHtml(lang)}">${escapeHtml(lang)}</option>`).join('')}
            </select>
          </label>

          <fieldset style="border:0;padding:0;margin:0">
            <legend style="font-size:13px;font-weight:700;margin-bottom:9px">Daily study goal</legend>
            <div class="choice-row">
              ${[15, 20, 30, 45].map(n => `<label class="choice"><input type="radio" name="goal" value="${n}" ${n === 30 ? 'checked' : ''} /><span>${n} min</span></label>`).join('')}
            </div>
          </fieldset>

          <p id="auth-error" class="form-error" role="alert"></p>
          <button class="primary" type="submit">Create student profile <span aria-hidden="true">→</span></button>
        </form>
      `}
    </section>
  `;

  app.querySelectorAll('[data-auth-tab]').forEach(tab => {
    tab.onclick = () => {
      authMode = tab.dataset.authTab;
      renderAuth();
    };
  });

  if (authMode === 'login') {
    document.querySelector('#student-login-form').onsubmit = async event => {
      event.preventDefault();
      const errEl = document.querySelector('#auth-error');
      errEl.textContent = '';
      const fd = new FormData(event.currentTarget);
      try {
        workspace = await apiJson('/api/student/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }),
        });
        if (location.search) history.replaceState(null, '', location.pathname);
        hydrateFocusFromWorkspace();
        updateStorageFooter();
        setNav('today');
        render();
      } catch (err) {
        errEl.textContent = err.message;
      }
    };
  } else {
    const regForm = document.querySelector('#student-register-form');
    bindProfileFormSelectors(regForm, defaultLevel, defaultSubjects);
    regForm.onsubmit = async event => {
      event.preventDefault();
      const errEl = document.querySelector('#auth-error');
      errEl.textContent = '';
      const fd = new FormData(regForm);
      const selectedSubjects = [...regForm.querySelectorAll('input[name="subjects"]:checked')].map(el => el.value);
      if (!selectedSubjects.length) {
        errEl.textContent = 'Select at least one subject to study.';
        return;
      }
      try {
        workspace = await apiJson('/api/student/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            name: fd.get('name'),
            email: fd.get('email'),
            password: fd.get('password'),
            level: fd.get('level'),
            subjects: selectedSubjects,
            subject: selectedSubjects[0],
            language: fd.get('language'),
            goal: Number(fd.get('goal') || 30),
          }),
        });
        if (location.search) history.replaceState(null, '', location.pathname);
        hydrateFocusFromWorkspace();
        updateStorageFooter();
        setNav('today');
        render();
      } catch (err) {
        errEl.textContent = err.message;
      }
    };
  }
}

function renderProfileEdit() {
  const p = workspace.profile;
  const selectedSubjects = p.subjects?.length ? p.subjects : [p.subject];
  app.innerHTML = `
    <section class="setup-wrap">
      <p class="eyebrow">Profile &amp; settings</p>
      <h1>Update your study plan.</h1>
      <p class="muted">Signed in as ${escapeHtml(p.email)}. Changes save to your account.</p>

      <form id="profile-edit-form" class="card setup-form">
        <label>Your name<input name="name" required maxlength="80" value="${escapeHtml(p.name)}" /></label>

        <div>
          <p style="font-size:13px;font-weight:700;margin:0 0 8px">Class or exam level</p>
          <input type="hidden" name="level" value="${escapeHtml(p.level)}" />
          <div class="chip-group">
            ${curriculum.levels.map(lvl => `<button type="button" class="chip level-chip ${lvl === p.level ? 'active' : ''}" data-level="${escapeHtml(lvl)}">${escapeHtml(lvl)}</button>`).join('')}
          </div>
        </div>

        <div>
          <p style="font-size:13px;font-weight:700;margin:0 0 8px">Subjects being studied</p>
          <div id="subject-chips-holder">${renderSubjectPicker('subject-chips', p.level, selectedSubjects)}</div>
          <div style="display:flex;gap:8px;margin-top:10px">
            <input id="custom-subject-input" type="text" maxlength="80" placeholder="Add another subject (optional)" />
            <button type="button" class="soft-button" id="add-custom-subject" style="flex-shrink:0">Add</button>
          </div>
        </div>

        <label>Preferred language
          <select name="language">
            ${curriculum.languages.map(lang => `<option value="${escapeHtml(lang)}" ${lang === p.language ? 'selected' : ''}>${escapeHtml(lang)}</option>`).join('')}
          </select>
        </label>

        <fieldset style="border:0;padding:0;margin:0">
          <legend style="font-size:13px;font-weight:700;margin-bottom:9px">Daily study goal</legend>
          <div class="choice-row">
            ${[15, 20, 30, 45].map(n => `<label class="choice"><input type="radio" name="goal" value="${n}" ${p.goal === n ? 'checked' : ''} /><span>${n} min</span></label>`).join('')}
          </div>
        </fieldset>

        <p id="profile-error" class="form-error" role="alert"></p>
        <div class="button-row" style="justify-content:flex-start">
          <button class="primary" type="submit">Save my plan</button>
          <button class="soft-button" type="button" id="cancel-profile">Cancel</button>
          <button class="text-button" type="button" id="student-logout" style="margin-left:auto">Sign out</button>
        </div>
      </form>
    </section>
  `;

  const form = document.querySelector('#profile-edit-form');
  bindProfileFormSelectors(form, p.level, selectedSubjects);

  document.querySelector('#cancel-profile').onclick = () => {
    editingProfile = false;
    render();
  };

  document.querySelector('#student-logout').onclick = async () => {
    await apiJson('/api/student/auth/logout', { method: 'POST' });
    workspace = null;
    editingProfile = false;
    memoryAskState = null;
    memoryGraphState = null;
    authMode = 'login';
    updateStorageFooter();
    render();
  };

  form.onsubmit = async event => {
    event.preventDefault();
    const errEl = document.querySelector('#profile-error');
    errEl.textContent = '';
    const fd = new FormData(form);
    const chosen = [...form.querySelectorAll('input[name="subjects"]:checked')].map(el => el.value);
    if (!chosen.length) {
      errEl.textContent = 'Select at least one subject.';
      return;
    }
    const active = chosen.includes(p.subject) ? p.subject : chosen[0];
    try {
      workspace = await apiJson('/api/student/profile', {
        method: 'PUT',
        body: JSON.stringify({
          name: fd.get('name'),
          level: fd.get('level'),
          subjects: chosen,
          subject: active,
          language: fd.get('language'),
          goal: Number(fd.get('goal') || 30),
        }),
      });
      editingProfile = false;
      hydrateFocusFromWorkspace();
      updateStorageFooter();
      render();
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

function addMemoryFormMarkup(defaultSubject) {
  const subjects = workspace.profile.subjects?.length ? workspace.profile.subjects : [defaultSubject];
  return `
    <form id="add-memory-form" class="card setup-form" style="margin-top:16px">
      <div class="session-head">
        <div>
          <p class="eyebrow">Add to Geniffy memory</p>
          <h3>Record a study note or gap</h3>
        </div>
        <button type="button" class="text-button" id="cancel-add-memory">Close</button>
      </div>
      <div class="form-columns" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px">
        <label>Subject
          <select name="subject">
            ${subjects.map(s => `<option value="${escapeHtml(s)}" ${s === defaultSubject ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
          </select>
        </label>
        <label>Topic or concept<input name="topic" required maxlength="200" placeholder="e.g. Quadratic discriminant" /></label>
      </div>
      <label>What tripped you up or what should LockIN remember?
        <textarea name="note" rows="2" required maxlength="2000" placeholder="e.g. Check b^2 - 4ac signs carefully before taking the square root"></textarea>
      </label>
      <p id="add-memory-error" class="form-error" role="alert"></p>
      <div class="button-row" style="justify-content:flex-start">
        <button class="primary" type="submit">Save to memory</button>
      </div>
    </form>
  `;
}

function bindAddMemoryForm() {
  const form = document.querySelector('#add-memory-form');
  if (!form) return;
  document.querySelector('#cancel-add-memory').onclick = () => {
    addingMemory = false;
    render();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const errEl = document.querySelector('#add-memory-error');
    errEl.textContent = '';
    const fd = new FormData(form);
    try {
      const res = await apiJson('/api/student/memories', {
        method: 'POST',
        body: JSON.stringify({
          level: workspace.profile.level,
          subject: fd.get('subject'),
          topic: fd.get('topic'),
          note: fd.get('note'),
        }),
      });
      workspace.memories = res.memories;
      memoryGraphState = null;
      mergeGeniffyStatus(res.geniffy);
      addingMemory = false;
      updateStorageFooter();
      render();
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

function renderToday() {
  const p = workspace.profile;
  const lesson = workspace.lesson;
  const data = todayData();
  const activeMemories = currentMemories().active;
  const hasLesson = lesson.questions.length > 0;
  const subjects = p.subjects?.length ? p.subjects : [p.subject];
  const classroomSummary = workspace.classroomSummary || { enrolledCount: 0, pendingCount: 0, lessons: [] };
  const matchingLessons = classroomSummary.lessons.filter(item => item.subject === lesson.subject);
  const gen = workspace.storage?.geniffy || {};
  const hasBriefing = Boolean(gen.briefingText || (gen.learnedFacts && gen.learnedFacts.length));

  app.innerHTML = `
    <section class="intro">
      <p class="eyebrow">${new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date())}</p>
      <h1>${escapeHtml(greetingForNow(p.name))}! <span aria-hidden="true">✦</span></h1>
      <p>Your plan is here when you’re ready. One focused block at a time.</p>
    </section>

    <div class="subject-bar" aria-label="Your subjects">
      ${subjects.map(subj => `
        <button type="button" class="chip switch-subject ${subj === lesson.subject ? 'active' : ''}" data-subject="${escapeHtml(subj)}">
          ${escapeHtml(subj)}
        </button>
      `).join('')}
      <button type="button" class="text-button" id="manage-subjects">+ Manage subjects</button>
      <button type="button" class="text-button" id="toggle-add-memory" style="margin-left:auto">+ Add study memory</button>
    </div>

    ${addingMemory ? addMemoryFormMarkup(lesson.subject) : ''}

    <div class="home-grid">
      <div>
        <section class="card goal-card">
          <div class="goal-top">
            <div>
              <p class="eyebrow">Today’s goal</p>
              <strong>${data.minutes} <span style="font-size:16px;font-weight:600">/ ${p.goal} min</span></strong>
            </div>
            <span class="tag mint">${goalPercent()}% done</span>
          </div>
          <div class="progress-track" role="progressbar" aria-label="Daily goal progress" aria-valuenow="${data.minutes}" aria-valuemin="0" aria-valuemax="${p.goal}">
            <div class="progress-fill" style="width:${goalPercent()}%"></div>
          </div>
          <p class="muted" style="margin:0">
            ${data.minutes >= p.goal
              ? 'You reached your goal today. Nice work.'
              : `${p.goal - data.minutes} minutes left in your flexible daily goal.`}
          </p>
          <div class="today-breakdown" aria-label="Today's focus minutes by subject">
            ${subjects.map(subj => {
              const sData = subjectTodayData(subj);
              return `<span class="today-subj-pill">${escapeHtml(subj)} · <strong>${sData.minutes}m</strong></span>`;
            }).join('')}
          </div>
        </section>

        ${workspace.memories.active.length ? `
          <section class="card session-card danger-banner">
            <div class="session-head">
              <div>
                <p class="eyebrow" style="color:#8c4d32">Before-the-exam refresher</p>
                <h3>Danger List · ${workspace.memories.active.length} ${workspace.memories.active.length === 1 ? 'trap' : 'traps'} to lock in</h3>
                <p>One button for a calm 5-minute refresher built strictly from your active traps (0/2) and almost-there topics (1/2).</p>
              </div>
              <button class="peach-button" type="button" id="open-danger-list">Open 5-min Danger List <span aria-hidden="true">→</span></button>
            </div>
          </section>
        ` : ''}

        ${hasLesson ? `
          <section class="card session-card">
            <div class="session-head">
              <div>
                <p class="eyebrow">${escapeHtml(lesson.subject)} · ${escapeHtml(lesson.level)}</p>
                <h2>${escapeHtml(lesson.title)}</h2>
                <p>${escapeHtml(lesson.topic)}</p>
              </div>
              <span class="tag lavender">15 min focus</span>
            </div>
            <div class="button-row" style="justify-content:flex-start">
              <button class="primary" type="button" id="start-focus">${focusInProgress ? 'Resume focus session' : 'Start a focus session'} <span aria-hidden="true">→</span></button>
              <button class="text-button" type="button" id="edit-lesson">${lesson.isCustom ? 'Edit custom lesson' : 'Customize lesson'}</button>
            </div>
          </section>

          <section class="card session-card">
            <div class="session-head">
              <div>
                <p class="eyebrow">Quick check</p>
                <h3>See what’s sticking</h3>
                <p>Three short questions on today’s topic. Mistakes are useful clues.</p>
              </div>
              <span class="tag mint">${lesson.questions.length} questions</span>
            </div>
            <button class="secondary" type="button" id="start-check">Take a quick check <span aria-hidden="true">→</span></button>
          </section>
        ` : `
          <section class="card session-card">
            <p class="eyebrow">${escapeHtml(lesson.subject)} · ${escapeHtml(lesson.level)}</p>
            <h2>Add your first topic</h2>
            <p>Create study notes and three check questions for ${escapeHtml(lesson.subject)} to start practising.</p>
            <button class="primary" type="button" id="edit-lesson">Add a lesson</button>
          </section>
        `}

        ${activeMemories.map(memory => {
          const isNote = String(memory.questionId).startsWith('note-');
          return `
            <section class="card session-card memory-reminder">
              <div class="session-head">
                <div>
                  <p class="eyebrow">Gentle review · remembered from ${escapeHtml(formatShortDate(memory.lastSeenAt))}</p>
                  <h3>${escapeHtml(memory.topic)}</h3>
                  ${!isNote ? `<p>${escapeHtml(memory.prompt)}</p>` : ''}
                  <p class="muted">${isNote ? escapeHtml(memory.reasoning) : `Your earlier reasoning: ${escapeHtml(memory.reasoning)}`}</p>
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                  ${streakMeter(memory.correctStreak, memory.status)}
                  <span class="tag peach">Ready to revisit</span>
                </div>
              </div>
              ${isNote
                ? `<button class="peach-button open-progress-mem" type="button">Manage in Progress</button>`
                : `<button class="peach-button review-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Review this topic</button>`}
            </section>
          `;
        }).join('')}

        ${matchingLessons.map(cl => `
          <section class="card session-card">
            <div class="session-head">
              <div>
                <p class="eyebrow">Classroom note · ${escapeHtml(cl.classroomName)}</p>
                <h3>${escapeHtml(cl.title)}</h3>
                ${cl.instructions ? `<p>${escapeHtml(cl.instructions)}</p>` : ''}
                <ul>${cl.notes.map(n => `<li>${escapeHtml(n)}</li>`).join('')}</ul>
              </div>
              <span class="tag mint">Teacher lesson</span>
            </div>
          </section>
        `).join('')}

      </div>

      <aside class="side-stack">
        <section class="card tip-card">
          <p class="eyebrow">A gentle reminder</p>
          <h3>Small steps count.</h3>
          <p>You’ve studied ${data.minutes} ${data.minutes === 1 ? 'minute' : 'minutes'} today. Ready for one more small step?</p>
        </section>

        ${hasBriefing ? `
          <section class="card side-card" style="background:#f5f1ff">
            <p class="eyebrow">Geniffy briefing · ${escapeHtml(gen.spaceId || '')}</p>
            <h3>What Geniffy remembers</h3>
            ${gen.briefingText
              ? `<p style="font-size:13px;white-space:pre-wrap">${escapeHtml(gen.briefingText.slice(0, 360))}${gen.briefingText.length > 360 ? '…' : ''}</p>`
              : `<ul style="padding-left:18px;margin:8px 0 0;font-size:13px;color:var(--muted)">${gen.learnedFacts.slice(0, 3).map(f => `<li>${escapeHtml(f.text)}</li>`).join('')}</ul>`}
            <button type="button" class="text-button open-progress-mem" style="margin-top:8px">Ask memory in Progress →</button>
          </section>
        ` : ''}

        <section class="card side-card">
          <p class="eyebrow">Your setup</p>
          <h3>${escapeHtml(p.level)} · ${escapeHtml(p.subject)}</h3>
          <p>Daily goal: ${p.goal} min · Language: ${escapeHtml(p.language)}</p>
          <button id="edit-profile" class="text-button" type="button" style="margin-top:8px">Edit my plan</button>
        </section>

        <section class="card side-card">
          <p class="eyebrow">Classroom</p>
          <h3>${classroomSummary.enrolledCount ? `${classroomSummary.enrolledCount} joined ${classroomSummary.enrolledCount === 1 ? 'classroom' : 'classrooms'}` : 'Join a classroom'}</h3>
          <p>${classroomSummary.pendingCount ? `${classroomSummary.pendingCount} pending ${classroomSummary.pendingCount === 1 ? 'activity' : 'activities'} waiting.` : 'Use a teacher join code to see classroom assignments and tests.'}</p>
          <a class="soft-button" href="student.html" style="margin-top:14px">Open classroom</a>
        </section>
      </aside>
    </div>

    ${(workspace.subjectsOverview || []).length ? `
      <section class="subjects-section subjects-full-width" aria-label="All selected subjects and syllabus progress">
        <div class="session-head" style="align-items:center">
          <div>
            <p class="eyebrow" style="margin-bottom:4px">All your subjects · ${(workspace.subjectsOverview || []).length} selected</p>
            <h2 style="margin:0">Complete your full syllabus</h2>
          </div>
          <button type="button" class="text-button" id="browse-all-syllabus">Browse topics →</button>
        </div>
        <div class="subjects-grid">
          ${(workspace.subjectsOverview || []).map((item, idx) => {
            const tint = ['lav', 'mint', 'peach'][idx % 3];
            const pct = item.totalTopics ? Math.round((item.completedCount / item.totalTopics) * 100) : 0;
            const isActive = item.subject === lesson.subject;
            const sToday = subjectTodayData(item.subject);
            const chosenMin = Number(subjectFocusMins[item.subject] || 15);
            return `
              <article class="subject-overview-card ${tint} ${isActive ? 'active-ring' : ''}">
                <div class="subject-card-head">
                  <h3>${escapeHtml(item.subject)}</h3>
                  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                    <span class="board-count">${sToday.minutes}m today</span>
                    <span class="board-count">${item.completedCount} / ${item.totalTopics} done</span>
                  </div>
                </div>
                <div class="subject-mini-progress" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
                  <div style="width:${pct}%"></div>
                </div>
                <p class="muted" style="margin:0;font-size:13px">Current topic: <strong>${escapeHtml(item.activeTopic)}</strong></p>
                <div class="subject-focus-row">
                  <select class="focus-min-select" data-subj-mins="${escapeHtml(item.subject)}" aria-label="Focus minutes for ${escapeHtml(item.subject)}">
                    ${[10, 15, 20, 25, 30, 45, 60].map(m => `<option value="${m}" ${chosenMin === m ? 'selected' : ''}>${m} min</option>`).join('')}
                  </select>
                  <button type="button" class="primary start-subj-focus" style="min-height:36px;padding:0 15px;font-size:13px" data-subject="${escapeHtml(item.subject)}" data-topic="${escapeHtml(item.activeTopic)}">Start focus →</button>
                </div>
                <div class="subject-card-actions">
                  <button type="button" class="soft-button open-subj-syllabus" data-subject="${escapeHtml(item.subject)}">Choose topic</button>
                  <button type="button" class="secondary open-subj-test" data-subject="${escapeHtml(item.subject)}" data-topic="${escapeHtml(item.activeTopic)}">15-Q Test</button>
                </div>
              </article>
            `;
          }).join('')}
        </div>
      </section>
    ` : ''}
  `;

  bindAddMemoryForm();
  document.querySelector('#toggle-add-memory').onclick = () => {
    addingMemory = !addingMemory;
    render();
  };
  document.querySelectorAll('.switch-subject').forEach(btn => {
    btn.onclick = async () => {
      if (btn.dataset.subject === lesson.subject) return;
      workspace = await apiJson('/api/student/active-subject', {
        method: 'PUT',
        body: JSON.stringify({ subject: btn.dataset.subject }),
      });
      hydrateFocusFromWorkspace();
      updateStorageFooter();
      render();
    };
  });
  document.querySelector('#manage-subjects').onclick = () => { editingProfile = true; render(); };
  document.querySelector('#browse-all-syllabus')?.addEventListener('click', () => { syllabusSubject = lesson.subject; setNav('syllabus'); render(); });
  document.querySelectorAll('[data-subj-mins]').forEach(sel => {
    sel.onchange = () => {
      subjectFocusMins[sel.dataset.subjMins] = Number(sel.value || 15);
    };
  });
  document.querySelectorAll('.start-subj-focus').forEach(btn => {
    btn.onclick = async () => {
      const targetSubj = btn.dataset.subject;
      const mins = Number(subjectFocusMins[targetSubj] || 15);
      if (targetSubj !== lesson.subject) {
        workspace = await apiJson('/api/student/active-subject', {
          method: 'PUT',
          body: JSON.stringify({ subject: targetSubj }),
        });
        focusInProgress = false;
        paused = false;
        updateStorageFooter();
      } else if (focusInProgress && Math.round(focusDuration / 60) !== mins) {
        focusInProgress = false;
      }
      startFocus(mins);
    };
  });
  document.querySelectorAll('.open-subj-syllabus').forEach(btn => {
    btn.onclick = () => { syllabusSubject = btn.dataset.subject; setNav('syllabus'); render(); };
  });
  document.querySelectorAll('.open-subj-test').forEach(btn => {
    btn.onclick = () => {
      testSubject = btn.dataset.subject;
      testTopic = btn.dataset.topic;
      testCustomTopic = '';
      testGenError = '';
      setNav('tests');
      render();
    };
  });
  document.querySelector('#open-danger-list')?.addEventListener('click', () => { dangerState = null; setNav('danger'); render(); });
  document.querySelector('#edit-profile').onclick = () => { editingProfile = true; render(); };
  document.querySelector('#edit-lesson')?.addEventListener('click', () => { editingLesson = true; render(); });
  if (hasLesson) {
    document.querySelector('#start-focus').onclick = focusInProgress ? resumeFocus : () => startFocus();
    document.querySelector('#start-check').onclick = () => startQuickCheck();
  }
  document.querySelectorAll('.review-memory').forEach(btn => {
    btn.onclick = () => startQuickCheck(btn.dataset.memoryId);
  });
  document.querySelectorAll('.open-progress-mem').forEach(btn => {
    btn.onclick = () => { setNav('progress'); render(); };
  });
}

function renderLessonEditor() {
  setNav('today');
  const lesson = workspace.lesson;
  const saved = workspace.profile.customLessons?.[`${lesson.level}|${lesson.subject}`];
  const field = (name, label, value = '') => `<label>${label}<input name="${name}" value="${escapeHtml(value)}" maxlength="250" required /></label>`;
  app.innerHTML = `
    <section class="setup-wrap">
      <p class="eyebrow">Your lesson · ${escapeHtml(lesson.level)} · ${escapeHtml(lesson.subject)}</p>
      <h1>${saved ? 'Edit' : 'Create'} a study topic</h1>
      <p class="muted">Save your own study notes and three check questions to your account.</p>
      <form id="lesson-form" class="card setup-form">
        ${field('title', 'Topic name', saved?.title || '')}
        <label>Study notes (one per line)<textarea name="notes" rows="4" maxlength="1500" required placeholder="Write one note per line">${escapeHtml(saved?.notes?.join('\n') || '')}</textarea></label>
        ${[0, 1, 2].map(index => {
          const row = saved?.questions?.[index] || [];
          return `
            <fieldset class="lesson-question"><legend>Question ${index + 1}</legend>
              ${field('prompt' + index, 'Question', row[0] || '')}
              ${field('correct' + index, 'Correct answer', row[1] || '')}
              ${field('wrongA' + index, 'Alternative answer 1', row[2] || '')}
              ${field('wrongB' + index, 'Alternative answer 2', row[3] || '')}
              ${field('explain' + index, 'Explanation', row[4] || '')}
            </fieldset>
          `;
        }).join('')}
        <p id="lesson-error" class="form-error" role="alert"></p>
        <div class="button-row" style="justify-content:flex-start">
          <button class="primary" type="submit">Save lesson</button>
          <button class="soft-button" type="button" id="cancel-lesson">Cancel</button>
        </div>
      </form>
    </section>
  `;
  document.querySelector('#cancel-lesson').onclick = () => { editingLesson = false; render(); };
  document.querySelector('#lesson-form').onsubmit = async event => {
    event.preventDefault();
    const errEl = document.querySelector('#lesson-error');
    errEl.textContent = '';
    const fd = new FormData(event.currentTarget);
    const questions = [0, 1, 2].map(i => ['prompt', 'correct', 'wrongA', 'wrongB', 'explain'].map(k => fd.get(k + i).trim()));
    const title = fd.get('title').trim();
    const notes = fd.get('notes').split('\n').map(line => line.trim()).filter(Boolean);
    try {
      workspace = await apiJson('/api/student/custom-lesson', {
        method: 'PUT',
        body: JSON.stringify({ level: lesson.level, subject: lesson.subject, title, notes, questions }),
      });
      editingLesson = false;
      setNav('today');
      render();
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

function startFocus(minutes = 15) {
  if (focusInProgress) return resumeFocus();
  const safeMins = typeof minutes === 'number' && Number.isFinite(minutes) ? minutes : 15;
  focusDuration = safeMins * 60;
  secondsLeft = safeMins * 60;
  focusInProgress = true;
  paused = false;
  setNav('focus');
  saveFocusDraft();
  render();
}

function resumeFocus() {
  paused = false;
  setNav('focus');
  render();
}

async function finishFocus() {
  clearInterval(focusTimer);
  const elapsedSeconds = Math.max(0, focusDuration - secondsLeft);
  const targetSubject = workspace?.lesson?.subject || workspace?.profile?.subject || '';
  const targetTopic = workspace?.lesson?.topic || '';
  focusInProgress = false;
  paused = false;
  secondsLeft = focusDuration;
  try {
    workspace = await apiJson('/api/student/focus-complete', {
      method: 'POST',
      body: JSON.stringify({
        dateKey: todayKey(),
        elapsedSeconds,
        completed: true,
        subject: targetSubject,
        topic: targetTopic,
      }),
    });
  } catch {
    // Keep flowing into Quick Check even if transient save fails.
  }
  startQuickCheck();
}

function renderFocus() {
  clearInterval(focusTimer);
  const lesson = workspace.lesson;
  const mins = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
  const secs = String(secondsLeft % 60).padStart(2, '0');
  const totalSec = Math.max(60, Number(focusDuration || 900));
  const circumference = 2 * Math.PI * 108;
  const ratio = Math.max(0, Math.min(1, secondsLeft / totalSec));
  const dashOffset = circumference * (1 - ratio);
  const activeHint = currentMemories().active[0];
  const selectedMin = Math.round(totalSec / 60);
  const elapsed = Math.max(0, totalSec - secondsLeft);

  app.innerHTML = `
    <section class="focus-layout">
      <div class="focus-top">
        <button class="text-button" type="button" id="back-today">← Today</button>
        <span class="tag lavender">${escapeHtml(lesson.subject)} · ${selectedMin} min focus</span>
      </div>
      <div class="card timer-card">
        <p class="eyebrow">${escapeHtml(lesson.title)}</p>
        <h1 style="font-size:30px;margin-bottom:10px">${escapeHtml(lesson.topic)}</h1>
        <div class="duration-pills" role="group" aria-label="Focus block duration">
          ${[10, 15, 25, 30, 45].map(m => `
            <button type="button" class="duration-pill ${selectedMin === m ? 'active' : ''}" data-focus-mins="${m}" ${elapsed > 10 && !paused ? 'disabled' : ''}>${m} min</button>
          `).join('')}
        </div>
        <div class="timer-ring-wrap">
          <svg class="timer-ring-svg" viewBox="0 0 244 244" aria-hidden="true">
            <defs>
              <linearGradient id="lockin-ring-grad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#9e87ed" />
                <stop offset="100%" stop-color="#6ac996" />
              </linearGradient>
            </defs>
            <circle class="timer-ring-track" cx="122" cy="122" r="108" />
            <circle class="timer-ring-fill" id="focus-ring-circle" cx="122" cy="122" r="108" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" />
          </svg>
          <div class="timer-inner">
            <div class="timer" role="timer" aria-live="off" aria-label="Time remaining">${mins}:${secs}</div>
            <span class="timer-state-dot ${paused ? 'paused' : ''}" aria-hidden="true"></span>
          </div>
        </div>
        <p class="timer-caption">${paused ? 'Paused. Take a breath or switch sprint length.' : 'One calm block at a time.'}</p>
        ${activeHint ? `
          <div class="focus-memory-chip">
            <strong>Remembered from Geniffy:</strong> Keep <em>${escapeHtml(activeHint.topic)}</em> in mind — ${escapeHtml((activeHint.reasoning || '').slice(0, 150))}
          </div>
        ` : ''}
        <div class="focus-notes">
          <h3>A quick refresher</h3>
          <ul>${lesson.notes.map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul>
        </div>
        <div class="button-row">
          <button class="soft-button" type="button" id="pause-focus">${paused ? 'Resume timer' : 'Pause'}</button>
          <button class="primary" type="button" id="finish-focus">Finish session <span aria-hidden="true">→</span></button>
        </div>
      </div>
    </section>
  `;
  document.querySelectorAll('[data-focus-mins]').forEach(btn => {
    btn.onclick = () => {
      const m = Number(btn.dataset.focusMins);
      focusDuration = m * 60;
      secondsLeft = m * 60;
      saveFocusDraft();
      renderFocus();
    };
  });
  document.querySelector('#back-today').onclick = async () => {
    clearInterval(focusTimer);
    paused = true;
    await saveFocusDraft();
    setNav('today');
    render();
  };
  document.querySelector('#pause-focus').onclick = () => {
    paused = !paused;
    saveFocusDraft();
    renderFocus();
  };
  document.querySelector('#finish-focus').onclick = finishFocus;
  focusTimer = setInterval(() => {
    if (paused) return;
    secondsLeft = Math.max(0, secondsLeft - 1);
    if (secondsLeft && secondsLeft % 30 === 0) saveFocusDraft();
    if (secondsLeft === 0) {
      clearInterval(focusTimer);
      finishFocus();
    } else {
      const timerEl = document.querySelector('.timer');
      if (timerEl) {
        timerEl.textContent = `${String(Math.floor(secondsLeft / 60)).padStart(2, '0')}:${String(secondsLeft % 60).padStart(2, '0')}`;
      }
      const ringEl = document.querySelector('#focus-ring-circle');
      if (ringEl) {
        const currentRatio = Math.max(0, Math.min(1, secondsLeft / Math.max(60, focusDuration)));
        ringEl.setAttribute('stroke-dashoffset', (circumference * (1 - currentRatio)).toFixed(2));
      }
    }
  }, 1000);
}

function startQuickCheck(memoryId = null, reviewOnly = false, retake = false, customQuestions = null, sources = []) {
  currentTestSources = Array.isArray(sources) ? sources : [];
  const lesson = workspace.lesson;
  if (customQuestions && customQuestions.length) {
    checkKind = 'review';
    checkQuestions = customQuestions.map(q => ({ ...q, _origPrompt: q.prompt, _origExplain: q.explain || '' }));
    questionQueue = checkQuestions.map((_, i) => i);
    questionIndex = 0;
    correctCount = 0;
    setNav('check');
    render();
    return;
  }
  if (!lesson.questions.length) return;
  const active = currentMemories().active.filter(m => !String(m.questionId).startsWith('note-'));
  const priorityIds = memoryId ? [memoryId] : [];
  priorityIds.push(...active.map(m => m.id));
  const prioritizedQIds = [...new Set(priorityIds)]
    .map(id => active.find(m => m.id === id)?.questionId)
    .filter(Boolean);
  checkKind = reviewOnly ? 'review' : retake ? 'retake' : 'topic';
  const allIds = retake
    ? lesson.questions.map(q => q.id).reverse()
    : reviewOnly
      ? prioritizedQIds
      : [...prioritizedQIds, ...lesson.questions.map(q => q.id)];
  const chosenIndices = [...new Set(allIds)]
    .map(id => lesson.questions.findIndex(q => q.id === id))
    .filter(idx => idx >= 0);
  if (!chosenIndices.length) return;
  checkQuestions = chosenIndices.map(idx => {
    const item = lesson.questions[idx];
    return { ...item, _origPrompt: item.prompt, _origExplain: item.explain || '' };
  });
  questionQueue = checkQuestions.map((_, i) => i);
  questionIndex = 0;
  correctCount = 0;
  setNav('check');
  render();
  const lang = resolvedTutorLang();
  if (lang !== 'English') {
    apiJson('/api/student/localize-questions', {
      method: 'POST',
      body: JSON.stringify({ questions: checkQuestions, languageMode: lang }),
    }).then(res => {
      if (activeView === 'check' && res.questions?.length === checkQuestions.length) {
        checkQuestions = res.questions;
        renderCheck();
      }
    }).catch(() => {});
  }
}

async function launchVariantForMemory(memory) {
  const opts = [memory.correctAnswer || 'Correct step', memory.lastAnswer || 'Common slip', 'Check rule again'].filter(Boolean);
  const uniqueOpts = [...new Set(opts)];
  while (uniqueOpts.length < 3) uniqueOpts.push(`Option ${uniqueOpts.length + 1}`);
  const res = await apiJson('/api/student/check-variant', {
    method: 'POST',
    body: JSON.stringify({
      questionId: memory.questionId,
      level: memory.level,
      subject: memory.subject,
      topic: memory.topic,
      prompt: memory.prompt || memory.topic,
      options: uniqueOpts.slice(0, 3),
      correctIndex: 0,
      explain: memory.diagnosedTrap || memory.reasoning || '',
      diagnosedTrap: memory.diagnosedTrap || '',
      languageMode: resolvedTutorLang(),
    }),
  });
  if (res.question) {
    startQuickCheck(null, true, false, [res.question]);
  }
}

function renderCheck() {
  stopSpeech();
  const lesson = workspace.lesson;
  const q = checkQuestions[questionIndex] || lesson.questions[questionQueue[questionIndex]];
  if (!q) {
    setNav('today');
    return renderToday();
  }
  const remembered = currentMemories().active.find(m => m.questionId === q.id);
  const lang = resolvedTutorLang();
  const SpeechApi = window.SpeechRecognition || window.webkitSpeechRecognition;

  const introLine = lang === 'Bengali'
    ? 'চলো একসাথে এই প্রশ্নটা ভেবে দেখি—ভুল হলে চিন্তার কিছু নেই, কারণটা বললেই আমি সাহায্য করব।'
    : lang === 'Banglish'
      ? 'Cholo eksathe ei question ta bhebe dekhi—bhul hole chap nei, karon ta bollei ami direct help korbo.'
      : 'Let’s work through this one together. Share how you think about it—out loud or in a quick note.';

  app.innerHTML = `
    <section class="check-wrap">
      <div class="focus-top">
        <button class="text-button" type="button" id="back-today">← Today</button>
        <div class="lang-switch-row" role="group" aria-label="Tutor language">
          ${[['English', 'English'], ['Bengali', 'বাংলা'], ['Banglish', 'Banglish']].map(([code, label]) => `
            <button type="button" class="lang-pill ${lang === code ? 'active' : ''}" data-tutor-lang="${code}">${label}</button>
          `).join('')}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          ${remembered ? streakMeter(remembered.correctStreak, remembered.status) : ''}
          <span class="tag ${q.isVariant ? 'lavender' : 'mint'}">${q.isVariant ? 'Fresh variant · ' : remembered ? 'Remembered · ' : ''}Q ${questionIndex + 1} / ${checkQuestions.length}</span>
        </div>
      </div>

      <div class="tutor-chat" id="tutor-chat-thread">
        ${currentTestSources.length ? `
          <div class="grounding-sources">
            <span><strong>Google Search sources:</strong></span>
            ${currentTestSources.map(s => `<a href="${escapeHtml(s.url)}" target="_blank" rel="noreferrer">${escapeHtml(s.title)} ↗</a>`).join('')}
          </div>
        ` : ''}
        <div class="tutor-bubble">
          <img class="tutor-avatar" src="LockIN_Logo.png?v=1" alt="" width="34" height="34" />
          <div class="tutor-bubble-body">
            <p class="tutor-name">LockIN Tutor · ${escapeHtml(lesson.subject)} ${remembered?.diagnosedTrap ? `<span class="trap-chip" style="margin:0">Past trap: ${escapeHtml(remembered.diagnosedTrap)}</span>` : ''}</p>
            <p style="margin:0 0 8px;color:var(--muted);font-size:14px">${escapeHtml(introLine)}</p>
            <p class="question-prompt" style="margin:0">${escapeHtml(q.prompt)}</p>
          </div>
        </div>
        <div id="geniffy-context-hint"></div>
      </div>

      <form id="question-form" class="card question">
        <div class="answers">
          ${q.options.map((opt, i) => `
            <label class="answer-option">
              <input type="radio" name="answer" value="${i}" required />
              <span>${escapeHtml(opt)}</span>
            </label>
          `).join('')}
        </div>

        <div class="reason-composer">
          <div class="reason-head">
            <label for="reasoning-input" style="margin:0">Explain your thinking <span class="muted" style="font-weight:500">(optional, helps tutor reply to YOU)</span></label>
            <button type="button" class="mic-btn" id="mic-reason-btn" ${SpeechApi ? '' : 'disabled title="Voice dictation requires Chrome or Edge on localhost/HTTPS"'}>
              <span aria-hidden="true">🎤</span>
              <span id="mic-btn-label">${SpeechApi ? 'Speak thinking' : 'Mic unavailable'}</span>
            </button>
          </div>
          <textarea id="reasoning-input" name="reasoning" rows="2" placeholder="${lang === 'Bengali' ? 'তুমি কেন এই উত্তরটা বেছেছ, নিজের ভাষায় লেখো বা মাইকে বলো…' : lang === 'Banglish' ? 'Tumi keno ei option ta choose korle, likhe ba mic e bolo…' : 'Say or type why this option feels right…'}"></textarea>
          <p class="muted" id="mic-status" style="font-size:12px;margin:0"></p>
        </div>

        <div id="answer-feedback" aria-live="polite" style="margin-top:14px"></div>
        <div class="button-row" style="justify-content:flex-start;margin-top:12px" id="question-action-row">
          <button class="secondary question-submit" type="submit">${lang === 'Bengali' ? 'টিউটরকে দেখাও' : lang === 'Banglish' ? 'Tutor ke dekhao' : 'Reply to tutor'}</button>
          <button class="soft-button" type="button" id="try-variant-btn" hidden>Try a fresh variant →</button>
        </div>
      </form>
    </section>
  `;

  apiJson('/api/student/memories/context', {
    method: 'POST',
    body: JSON.stringify({ subject: lesson.subject, topic: q.topic, prompt: q.prompt }),
  }).then(ctx => {
    const hintBox = document.querySelector('#geniffy-context-hint');
    if (hintBox && ctx.found && ctx.context) {
      hintBox.innerHTML = `<div class="tutor-bubble" style="background:#fffaf0;border-color:#f0dec6"><img class="tutor-avatar" src="LockIN_Logo.png?v=1" alt="" width="34" height="34" /><div class="tutor-bubble-body"><p class="tutor-name" style="color:#8c5433">Geniffy recalled your past note</p><p style="margin:0;font-size:14px;line-height:1.5">${escapeHtml(ctx.context.slice(0, 260))}</p></div></div>`;
    }
  }).catch(() => {});

  document.querySelectorAll('[data-tutor-lang]').forEach(btn => {
    btn.onclick = async () => {
      const next = btn.dataset.tutorLang;
      if (next === lang) return;
      tutorLanguage = next;
      if (next === 'English') {
        checkQuestions = checkQuestions.map(item => ({
          ...item,
          prompt: item._origPrompt || item.prompt,
          explain: item._origExplain ?? item.explain,
        }));
      } else {
        try {
          const sourceQs = checkQuestions.map(item => ({
            ...item,
            prompt: item._origPrompt || item.prompt,
            explain: item._origExplain ?? item.explain,
          }));
          const res = await apiJson('/api/student/localize-questions', {
            method: 'POST',
            body: JSON.stringify({ questions: sourceQs, languageMode: next }),
          });
          if (res.questions?.length === checkQuestions.length) {
            checkQuestions = res.questions.map((updated, i) => ({
              ...updated,
              _origPrompt: checkQuestions[i]._origPrompt,
              _origExplain: checkQuestions[i]._origExplain,
            }));
          }
        } catch {
          // Keep current prompts if offline
        }
      }
      renderCheck();
    };
  });

  const micBtn = document.querySelector('#mic-reason-btn');
  const micLabel = document.querySelector('#mic-btn-label');
  const micStatus = document.querySelector('#mic-status');
  const reasonInput = document.querySelector('#reasoning-input');
  if (SpeechApi && micBtn) {
    micBtn.onclick = () => {
      if (isListening) {
        stopSpeech();
        micBtn.classList.remove('listening');
        micLabel.textContent = 'Speak thinking';
        micStatus.textContent = '';
        return;
      }
      try {
        const rec = new SpeechApi();
        rec.lang = lang === 'English' ? 'en-IN' : 'bn-IN';
        rec.interimResults = true;
        rec.continuous = false;
        const baseText = reasonInput.value.trim();
        rec.onstart = () => {
          isListening = true;
          micBtn.classList.add('listening');
          micLabel.textContent = 'Listening… tap to stop';
          micStatus.textContent = `Listening in ${rec.lang} — speak your reasoning naturally.`;
        };
        rec.onresult = event => {
          let transcript = '';
          for (let i = 0; i < event.results.length; i += 1) {
            transcript += event.results[i][0].transcript;
          }
          reasonInput.value = [baseText, transcript.trim()].filter(Boolean).join(' ');
        };
        rec.onerror = err => {
          micStatus.textContent = `Mic paused (${err.error || 'permission needed'}). You can keep typing anytime.`;
          stopSpeech();
          micBtn.classList.remove('listening');
          micLabel.textContent = 'Speak thinking';
        };
        rec.onend = () => {
          isListening = false;
          micBtn.classList.remove('listening');
          micLabel.textContent = 'Speak thinking';
        };
        speechRec = rec;
        rec.start();
      } catch {
        micStatus.textContent = 'Could not start microphone in this browser.';
      }
    };
  }

  document.querySelector('#back-today').onclick = () => { stopSpeech(); setNav('today'); render(); };
  document.querySelector('#question-form').addEventListener('submit', event => {
    event.preventDefault();
    stopSpeech();
    const form = event.currentTarget;
    const answer = Number(new FormData(form).get('answer'));
    const feedback = document.querySelector('#answer-feedback');
    const thread = document.querySelector('#tutor-chat-thread');
    const reasoning = String(new FormData(form).get('reasoning') || '').trim();

    const submitToBackend = async explanation => {
      const submitBtn = form.querySelector('.question-submit');
      const variantBtn = document.querySelector('#try-variant-btn');
      submitBtn.disabled = true;
      try {
        const res = await apiJson('/api/student/check-answer', {
          method: 'POST',
          body: JSON.stringify({
            questionId: q.id,
            level: lesson.level,
            subject: lesson.subject,
            topic: q.topic,
            prompt: q.prompt,
            options: q.options,
            correctIndex: q.answer,
            selectedIndex: answer,
            explain: q.explain || '',
            reasoning: explanation,
            languageMode: resolvedTutorLang(),
          }),
        });
        workspace.memories = res.memories;
        memoryGraphState = null;
        mergeGeniffyStatus(res.geniffy);
        updateStorageFooter();
        if (res.correct) correctCount += 1;

        const studentMsg = document.createElement('div');
        studentMsg.className = 'student-bubble';
        studentMsg.innerHTML = `<strong>You chose: ${escapeHtml(q.options[answer])}</strong>${escapeHtml(explanation || 'No explanation added.')}`;
        thread?.appendChild(studentMsg);

        const tr = res.tutorReply || {};
        const masteryNote = res.mastery?.mastered
          ? ' Nice work — 2/2 mastery locked in and retired!'
          : res.mastery
            ? ` Mastery streak: ${res.mastery.correctStreak} of 2.`
            : '';
        const tutorMsg = document.createElement('div');
        tutorMsg.className = `tutor-bubble ${res.correct ? 'mint' : ''}`;
        tutorMsg.innerHTML = `
          <img class="tutor-avatar" src="LockIN_Logo.png?v=1" alt="" width="34" height="34" />
          <div class="tutor-bubble-body">
            <p class="tutor-name">
              <span>${res.correct ? 'Breakthrough' : 'LockIN Tutor'}</span>
              ${tr.usedGeniffy ? '<span class="tag lavender" style="padding:2px 8px;font-size:11px">Used Geniffy memory</span>' : ''}
              ${tr.mode === 'gemini' ? '<span class="tag mint" style="padding:2px 8px;font-size:11px">Live tutor</span>' : ''}
            </p>
            <p style="margin:0 0 6px;line-height:1.55">${escapeHtml(tr.reply || q.explain)}${escapeHtml(masteryNote)}</p>
            ${tr.tip ? `<p class="muted" style="margin:0;font-size:13px">${escapeHtml(tr.tip)}</p>` : ''}
            ${!res.correct && tr.diagnosedTrap ? `<span class="trap-chip">Thinking trap saved: ${escapeHtml(tr.diagnosedTrap)}</span>` : ''}
          </div>
        `;
        thread?.appendChild(tutorMsg);
        feedback.innerHTML = '';

        form.querySelectorAll('input, textarea').forEach(el => { el.disabled = true; });
        if (micBtn) micBtn.disabled = true;
        submitBtn.textContent = questionIndex + 1 === checkQuestions.length ? 'Finish check-in' : 'Next question →';
        submitBtn.type = 'button';
        submitBtn.disabled = false;
        submitBtn.onclick = advanceQuestion;

        if (!res.correct && variantBtn) {
          variantBtn.hidden = false;
          variantBtn.onclick = async () => {
            variantBtn.disabled = true;
            variantBtn.textContent = 'Generating fresh variant…';
            try {
              const vres = await apiJson('/api/student/check-variant', {
                method: 'POST',
                body: JSON.stringify({
                  questionId: q.id,
                  level: lesson.level,
                  subject: lesson.subject,
                  topic: q.topic,
                  prompt: q.prompt,
                  options: q.options,
                  correctIndex: q.answer,
                  explain: q.explain || '',
                  diagnosedTrap: tr.diagnosedTrap || '',
                  languageMode: resolvedTutorLang(),
                }),
              });
              if (vres.question) {
                checkQuestions.splice(questionIndex + 1, 0, {
                  ...vres.question,
                  _origPrompt: vres.question.prompt,
                  _origExplain: vres.question.explain || '',
                });
                questionQueue = checkQuestions.map((_, i) => i);
                questionIndex += 1;
                renderCheck();
              }
            } catch {
              variantBtn.textContent = 'Could not generate variant';
            }
          };
        }
      } catch (err) {
        feedback.innerHTML = `<div class="feedback try">${escapeHtml(err.message)}</div>`;
        submitBtn.disabled = false;
      }
    };

    if (answer !== q.answer && !reasoning) {
      const submitBtn = form.querySelector('.question-submit');
      submitBtn.type = 'button';
      submitBtn.disabled = true;
      feedback.innerHTML = `
        <div class="tutor-bubble" style="background:#fff4ed;border-color:#ffcfb9">
          <img class="tutor-avatar" src="LockIN_Logo.png?v=1" alt="" width="34" height="34" />
          <div class="tutor-bubble-body">
            <p class="tutor-name" style="color:#8c4d32">Before I explain — tell me what clicked!</p>
            <p style="margin:0 0 10px;font-size:13px">One quick line helps LockIN remember the exact slip instead of guessing.</p>
            <textarea id="follow-up-reason" rows="2" placeholder="I chose it because…"></textarea>
            <div class="button-row" style="justify-content:flex-start;margin-top:10px">
              <button class="soft-button" type="button" id="not-sure">I’m not sure yet</button>
              <button class="secondary" type="button" id="save-follow-up">Tell tutor</button>
            </div>
          </div>
        </div>
      `;
      document.querySelector('#not-sure').onclick = () => submitToBackend('I’m not sure yet.');
      document.querySelector('#save-follow-up').onclick = () => {
        const followup = document.querySelector('#follow-up-reason').value.trim();
        if (!followup) {
          document.querySelector('#follow-up-reason').focus();
          return;
        }
        submitToBackend(followup);
      };
      return;
    }

    submitToBackend(reasoning);
  });
}

function renderDangerList() {
  app.innerHTML = `
    <section class="intro">
      <button class="text-button" type="button" id="danger-back">← Today</button>
      <p class="eyebrow" style="margin-top:10px;color:#8c4d32">Before-the-exam refresher</p>
      <h1>Your 5-minute Danger List.</h1>
      <p>Built strictly from your active thinking traps (0/2) and concepts one recall away from mastery (1/2).</p>
    </section>
    <div id="danger-content"><p class="muted">Loading your Danger List…</p></div>
  `;
  document.querySelector('#danger-back').onclick = () => { setNav('today'); render(); };

  apiJson('/api/student/danger-list').then(data => {
    dangerState = data;
    const box = document.querySelector('#danger-content');
    if (!box) return;
    if (!data.totalCount) {
      box.innerHTML = '<section class="card empty-state"><div class="result-icon">🌿</div><h2>All clear!</h2><p class="muted">Zero active traps or half-mastered items right now. You’re ready for the test.</p></section>';
      return;
    }
    const renderItem = item => `
      <article class="board-card">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="tag lavender" style="padding:3px 9px;font-size:11px">${escapeHtml(item.subject)}</span>
          ${streakMeter(item.correctStreak, item.status)}
        </div>
        <h4>${escapeHtml(item.topic)}</h4>
        <p>${escapeHtml(item.quickTip)}</p>
        ${item.reasoning ? `<p style="font-size:12px;color:#8c4d32">Your earlier note: “${escapeHtml(item.reasoning.slice(0, 120))}”</p>` : ''}
        <div class="board-actions">
          <button type="button" class="text-button danger-variant-btn" data-mem-id="${escapeHtml(item.id)}">Drill fresh variant →</button>
        </div>
      </article>
    `;
    box.innerHTML = `
      <div class="button-row" style="justify-content:flex-start;margin-bottom:16px">
        <button class="primary" type="button" id="start-danger-drill">Start 5-min fresh variant drill →</button>
        <span class="tag peach">~${data.estimatedMinutes} min · ${data.totalCount} ${data.totalCount === 1 ? 'item' : 'items'}</span>
      </div>
      <div class="danger-grid">
        <section class="danger-col peach">
          <div class="board-col-head"><h3>Active thinking traps (0/2)</h3><span class="board-count">${data.activeTraps.length}</span></div>
          ${data.activeTraps.length ? data.activeTraps.map(renderItem).join('') : '<p class="board-empty">No 0/2 traps right now.</p>'}
        </section>
        <section class="danger-col lavender">
          <div class="board-col-head"><h3>Almost locked in (1/2)</h3><span class="board-count">${data.almostThere.length}</span></div>
          ${data.almostThere.length ? data.almostThere.map(renderItem).join('') : '<p class="board-empty">No 1/2 topics yet.</p>'}
        </section>
      </div>
    `;
    const allItems = [...data.activeTraps, ...data.almostThere];
    document.querySelector('#start-danger-drill')?.addEventListener('click', async btnEv => {
      const btn = btnEv.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Building fresh variants…';
      try {
        const picked = allItems.slice(0, 3);
        const generated = [];
        for (const mem of picked) {
          const opts = [mem.correctAnswer || 'Apply core rule', mem.lastAnswer || 'Common slip', 'Re-check sign/units'];
          const uniq = [...new Set(opts)];
          while (uniq.length < 3) uniq.push(`Option ${uniq.length + 1}`);
          const res = await apiJson('/api/student/check-variant', {
            method: 'POST',
            body: JSON.stringify({
              questionId: mem.questionId,
              level: mem.level,
              subject: mem.subject,
              topic: mem.topic,
              prompt: mem.prompt || mem.topic,
              options: uniq.slice(0, 3),
              correctIndex: 0,
              explain: mem.quickTip,
              diagnosedTrap: mem.diagnosedTrap || '',
              languageMode: resolvedTutorLang(),
            }),
          });
          if (res.question) generated.push(res.question);
        }
        if (generated.length) startQuickCheck(null, true, false, generated);
      } catch {
        btn.disabled = false;
        btn.textContent = 'Could not build drill — retry';
      }
    });
    box.querySelectorAll('.danger-variant-btn').forEach(btn => {
      btn.onclick = () => {
        const mem = allItems.find(m => m.id === btn.dataset.memId);
        if (mem) launchVariantForMemory(mem);
      };
    });
  }).catch(() => {
    const box = document.querySelector('#danger-content');
    if (box) box.innerHTML = '<p class="form-error">Could not load Danger List.</p>';
  });
}

async function advanceQuestion() {
  if (questionIndex + 1 < checkQuestions.length) {
    questionIndex += 1;
    render();
    return;
  }
  const lesson = workspace.lesson;
  try {
    workspace = await apiJson('/api/student/checks', {
      method: 'POST',
      body: JSON.stringify({
        date: todayKey(),
        level: lesson.level,
        subject: lesson.subject,
        kind: checkKind,
        correct: correctCount,
        total: checkQuestions.length,
      }),
    });
  } catch {
    // Still show result view.
  }
  setNav('result');
  render();
}

function renderResult() {
  app.innerHTML = `
    <section class="setup-wrap">
      <div class="card empty-state">
        <div class="result-icon">${correctCount === checkQuestions.length ? '🌿' : '✨'}</div>
        <p class="eyebrow">Check-in complete</p>
        <h1>${correctCount === checkQuestions.length ? 'You’ve got this topic.' : 'You showed up and practised.'}</h1>
        <p class="muted">You answered ${correctCount} of ${checkQuestions.length} correctly. Every check-in helps you notice what to practise next.</p>
        <div class="button-row">
          <button class="primary" type="button" id="go-today">Back to today</button>
          <button class="soft-button" type="button" id="see-progress">View progress</button>
        </div>
      </div>
    </section>
  `;
  document.querySelector('#go-today').onclick = () => { setNav('today'); render(); };
  document.querySelector('#see-progress').onclick = () => { setNav('progress'); render(); };
}

function renderMemoryGraphSvg(graphRes) {
  const nodes = graphRes?.conceptNodes || [];
  const edges = graphRes?.conceptEdges || [];
  if (!nodes.length) {
    return '<p class="muted" style="margin:0;font-size:13px">Add a memory or complete a Quick Check to build your concept map.</p>';
  }
  const width = 760;
  const height = 270;
  const cx = width / 2;
  const cy = height / 2;
  const pos = new Map();
  const focus = nodes.find(n => n.kind === 'focus') || nodes[0];
  pos.set(focus.id, { x: cx, y: cy, r: 26, fill: '#b9a7f5', stroke: '#6b54b8' });

  const subjects = nodes.filter(n => n.kind === 'subject');
  const subjectCount = Math.max(1, subjects.length);
  subjects.forEach((subj, i) => {
    const angle = (i / subjectCount) * Math.PI * 2 - Math.PI / 2;
    const dist = subjects.length === 1 ? 82 : 102;
    const sx = cx + Math.cos(angle) * dist;
    const sy = cy + Math.sin(angle) * dist;
    pos.set(subj.id, { x: sx, y: sy, r: 19, fill: '#e8e0fd', stroke: '#7d66d1' });
  });

  const leaves = nodes.filter(n => n.kind === 'gap' || n.kind === 'mastered');
  leaves.forEach((leaf, i) => {
    const parentPos = pos.get(`subj:${leaf.subject}`) || { x: cx, y: cy };
    const spreadAngle = (i / Math.max(1, leaves.length)) * Math.PI * 2 - Math.PI / 4;
    const lx = Math.max(76, Math.min(width - 76, parentPos.x + Math.cos(spreadAngle) * 140));
    const ly = Math.max(42, Math.min(height - 46, parentPos.y + Math.sin(spreadAngle) * 76));
    pos.set(leaf.id, {
      x: lx,
      y: ly,
      r: 14,
      fill: leaf.kind === 'mastered' ? '#bfe8d1' : '#ffc5ac',
      stroke: leaf.kind === 'mastered' ? '#2b6647' : '#a15836',
    });
  });

  const edgeSvg = edges.map(e => {
    const a = pos.get(e.source);
    const b = pos.get(e.target);
    if (!a || !b || (a.x === b.x && a.y === b.y)) return '';
    return `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="#dfd6ee" stroke-width="1.6" />`;
  }).join('');

  const nodeSvg = nodes.map(n => {
    const p = pos.get(n.id);
    if (!p) return '';
    const shortLabel = n.label.length > 20 ? `${n.label.slice(0, 19)}…` : n.label;
    return `
      <g class="graph-node" data-ask-topic="${escapeHtml(n.label)}" tabindex="0" role="button" aria-label="Search memory for ${escapeHtml(n.label)}">
        <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.r}" fill="${p.fill}" stroke="${p.stroke}" stroke-width="2" />
        <text x="${p.x.toFixed(1)}" y="${(p.y + p.r + 14).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="700" fill="#2e253b">${escapeHtml(shortLabel)}</text>
      </g>
    `;
  }).join('');

  return `<svg class="graph-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Concept and study memory map">${edgeSvg}${nodeSvg}</svg>`;
}

function renderProgress() {
  const p = workspace.profile;
  const lesson = workspace.lesson;
  const sessions = Object.values(p.days || {}).reduce((sum, d) => sum + Number(d.sessions || 0), 0);
  const minutes = Number(p.totalMinutes || 0);
  const checks = (p.checks || []).length;
  const mem = currentMemories();
  const gen = workspace.storage?.geniffy || {};
  const promptSuggestions = [
    'What am I still missing?',
    'Which topics did I master?',
    `What notes do I have in ${lesson.subject}?`,
  ];

  const memoryCard = memory => {
    const isNote = String(memory.questionId).startsWith('note-');
    return `
      <article class="memory-item">
        <div style="flex:1">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="tag ${memory.masteredAt ? 'mint' : 'peach'}">${memory.masteredAt ? 'Mastered' : 'To review'}</span>
            ${streakMeter(memory.correctStreak, memory.status)}
            <span class="muted" style="font-size:12px">${escapeHtml(memory.subject)} · ${escapeHtml(memory.level)} · Seen ${escapeHtml(formatShortDate(memory.lastSeenAt))}</span>
          </div>
          <h3 style="margin:12px 0 6px">${escapeHtml(memory.topic)}</h3>
          ${!isNote ? `<p>${escapeHtml(memory.prompt)}</p>` : ''}
          <p class="muted">${isNote ? `Note: ${escapeHtml(memory.reasoning || '')}` : `Your answer: ${escapeHtml(memory.lastAnswer || '—')} · Your note: ${escapeHtml(memory.reasoning || 'No note yet.')}`}</p>
          ${editingMemoryId === memory.id ? `
            <textarea class="memory-edit" data-memory-note="${escapeHtml(memory.id)}" rows="3">${escapeHtml(memory.reasoning || '')}</textarea>
            <div class="button-row" style="justify-content:flex-start;margin-top:8px">
              <button class="soft-button save-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Save note</button>
              <button class="text-button cancel-memory" type="button">Cancel</button>
            </div>
          ` : ''}
        </div>
        <div class="memory-actions">
          ${!memory.masteredAt && !isNote && memory.subject === lesson.subject ? `<button class="text-button review-saved-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Review</button>` : ''}
          <button class="text-button correct-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Correct</button>
          <button class="text-button forget-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Forget</button>
        </div>
      </article>
    `;
  };

  app.innerHTML = `
    <section class="intro">
      <p class="eyebrow">Your progress</p>
      <h1>Look how far you’ve come.</h1>
      <p>This space is just for you. Every focus minute, remembered gap, and 2-streak mastery stays synced across sessions.</p>
    </section>

    <div class="home-grid">
      <section class="card">
        <p class="eyebrow">Your learning so far</p>
        <div class="progress-list">
          <div class="progress-item"><div><strong>Focus sessions</strong><p>Time you’ve made for learning</p></div><span class="tag mint">${sessions}</span></div>
          <div class="progress-item"><div><strong>Study time</strong><p>A little adds up</p></div><span class="tag lavender">${minutes} min</span></div>
          <div class="progress-item"><div><strong>Quick check-ins</strong><p>Practice makes learning stick</p></div><span class="tag mint">${checks}</span></div>
        </div>
      </section>
      <aside class="card tip-card">
        <p class="eyebrow">Current focus topic</p>
        <h3>${escapeHtml(lesson.title)}</h3>
        <p>${escapeHtml(lesson.topic)}. Keep practising at your own pace.</p>
        ${lesson.questions.length ? '<button class="peach-button" type="button" id="review-topic" style="margin-top:17px">Start a focus session</button>' : ''}
      </aside>
    </div>

    <section class="card memory-panel">
      <div class="session-head">
        <div>
          <p class="eyebrow">Memory transparency · Geniffy space ${escapeHtml(gen.spaceId || '')}</p>
          <h2>Remembered topics</h2>
          <p class="muted">Add study memories, inspect your concept map, ask Geniffy what you missed, or export a snapshot.</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <span class="tag peach">${mem.allActive.length} active</span>
          <button class="soft-button" type="button" id="toggle-add-memory-progress">+ Add memory</button>
          <button class="soft-button" type="button" id="refresh-geniffy-btn">Sync Geniffy</button>
          <button class="soft-button" type="button" id="export-memory-btn">Export JSON</button>
        </div>
      </div>

      ${addingMemory ? addMemoryFormMarkup(lesson.subject) : ''}

      <div class="geniffy-box">
        <p class="eyebrow" style="margin-bottom:6px">Ask or search your memory</p>
        <form id="ask-memory-form" class="ask-row">
          <input name="query" required maxlength="500" placeholder="e.g. What did I struggle with in factoring?" value="${escapeHtml(memoryAskState?.question || '')}" />
          <button class="secondary" type="submit">Ask memory</button>
        </form>
        <div class="ask-chips" aria-label="Quick memory prompts">
          ${promptSuggestions.map(q => `<button type="button" class="ask-chip" data-ask-chip="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join('')}
        </div>
        ${memoryAskState ? `
          <div class="ask-result">
            <strong>${escapeHtml(memoryAskState.mode === 'geniffy' ? 'Geniffy recall' : 'Local memory search')}:</strong>
            <p style="margin:6px 0 0">${escapeHtml(memoryAskState.answer || memoryAskState.message || 'No matching memories yet.')}</p>
            ${memoryAskState.citations?.length ? `
              <ul class="citation-list">${memoryAskState.citations.map(c => `<li>${escapeHtml(c.text)}</li>`).join('')}</ul>
            ` : memoryAskState.matches?.length ? `
              <ul class="citation-list">${memoryAskState.matches.map(m => `<li>${escapeHtml(m.text)}</li>`).join('')}</ul>
            ` : memoryAskState.savedMatches?.length ? `
              <ul class="citation-list">${memoryAskState.savedMatches.map(s => `<li>${escapeHtml(s.text)}</li>`).join('')}</ul>
            ` : ''}
          </div>
        ` : ''}
      </div>

      <div class="board-toggle-row" role="tablist" aria-label="Memory view mode">
        <button type="button" class="board-toggle-btn ${progressTab === 'board' ? 'active' : ''}" data-progress-tab="board">Memory Board</button>
        <button type="button" class="board-toggle-btn ${progressTab === 'graph' ? 'active' : ''}" data-progress-tab="graph">Concept Graph</button>
      </div>

      ${progressTab === 'board' ? (() => {
        const activeTraps = mem.allActive.filter(m => Number(m.correctStreak || 0) < 1);
        const almostThere = mem.allActive.filter(m => Number(m.correctStreak || 0) >= 1);
        const lockedIn = mem.allMastered;
        const boardCard = memory => {
          const isNote = String(memory.questionId).startsWith('note-');
          return `
            <article class="board-card">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
                <span class="tag lavender" style="padding:3px 9px;font-size:11px">${escapeHtml(memory.subject)}</span>
                ${streakMeter(memory.correctStreak, memory.status)}
              </div>
              <h4>${escapeHtml(memory.topic)}</h4>
              ${memory.diagnosedTrap ? `<span class="trap-chip" style="margin:0">${escapeHtml(memory.diagnosedTrap)}</span>` : ''}
              <p>${escapeHtml(isNote ? (memory.reasoning || '') : (memory.reasoning || memory.prompt || ''))}</p>
              ${editingMemoryId === memory.id ? `
                <textarea class="memory-edit" data-memory-note="${escapeHtml(memory.id)}" rows="2">${escapeHtml(memory.reasoning || '')}</textarea>
                <div class="board-actions">
                  <button class="soft-button save-memory" type="button" style="min-height:34px;padding:0 12px" data-memory-id="${escapeHtml(memory.id)}">Save</button>
                  <button class="text-button cancel-memory" type="button">Cancel</button>
                </div>
              ` : `
                <div class="board-actions">
                  ${!memory.masteredAt ? `<button class="text-button variant-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Variant →</button>` : ''}
                  <button class="text-button correct-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Edit</button>
                  <button class="text-button forget-memory" type="button" data-memory-id="${escapeHtml(memory.id)}">Forget</button>
                </div>
              `}
            </article>
          `;
        };
        return `
          <div class="memory-board">
            <section class="board-col peach">
              <div class="board-col-head"><h3>Active traps (0/2)</h3><span class="board-count">${activeTraps.length}</span></div>
              ${activeTraps.length ? activeTraps.map(boardCard).join('') : '<div class="board-empty">No active traps yet.</div>'}
            </section>
            <section class="board-col lavender">
              <div class="board-col-head"><h3>Almost there (1/2)</h3><span class="board-count">${almostThere.length}</span></div>
              ${almostThere.length ? almostThere.map(boardCard).join('') : '<div class="board-empty">Answer a gap right once to move it here.</div>'}
            </section>
            <section class="board-col mint">
              <div class="board-col-head"><h3>Locked in (2/2)</h3><span class="board-count">${lockedIn.length}</span></div>
              ${lockedIn.length ? lockedIn.map(boardCard).join('') : '<div class="board-empty">Two straight recalls lock concepts here.</div>'}
            </section>
          </div>
        `;
      })() : `
        <div class="graph-panel" id="memory-graph-panel">
          <div class="graph-header">
            <div>
              <p class="eyebrow" style="margin-bottom:4px">Interactive memory graph</p>
              <h3 style="margin:0">Subjects, active gaps &amp; mastered topics</h3>
            </div>
            <div class="graph-legend">
              <span class="legend-item"><span class="legend-dot" style="background:#b9a7f5"></span>Focus / Subject</span>
              <span class="legend-item"><span class="legend-dot" style="background:#ffc5ac"></span>Active gap</span>
              <span class="legend-item"><span class="legend-dot" style="background:#bfe8d1"></span>2/2 Mastered</span>
            </div>
          </div>
          <div class="graph-svg-wrap" id="memory-graph-canvas">
            ${memoryGraphState ? renderMemoryGraphSvg(memoryGraphState) : '<p class="muted" style="margin:12px">Loading concept map…</p>'}
          </div>
          <p class="muted" id="memory-graph-meta" style="margin:10px 0 0;font-size:12px">Click any node above to search your memory for that concept.</p>
        </div>
      `}

      ${gen.enabled && (gen.briefingText || (gen.lessons && gen.lessons.length)) ? `
        <div class="geniffy-box" style="background:#fffaf0;border-color:#eee6dc">
          <p class="eyebrow" style="margin-bottom:6px">Live Geniffy briefing (${gen.totalFacts || 0} distilled facts · ${gen.sourcesCount || 0} sources)</p>
          ${gen.briefingText ? `<pre>${escapeHtml(gen.briefingText)}</pre>` : ''}
          ${gen.lessons?.length ? `
            <div class="lessons-grid">
              ${gen.lessons.slice(0, 4).map(item => `
                <div class="lesson-distill-card">
                  <strong>${escapeHtml(item.text)}</strong>
                  ${item.when ? `<div class="muted">When: ${escapeHtml(item.when)}</div>` : ''}
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>
      ` : ''}
    </section>
  `;

  const runAsk = async query => {
    try {
      memoryAskState = await apiJson('/api/student/memories/ask', {
        method: 'POST',
        body: JSON.stringify({ query }),
      });
    } catch (err) {
      memoryAskState = { mode: 'error', question: query, message: err.message, citations: [], matches: [], savedMatches: [] };
    }
    render();
  };

  apiJson('/api/student/memories/graph').then(g => {
    memoryGraphState = g;
    const canvas = document.querySelector('#memory-graph-canvas');
    const meta = document.querySelector('#memory-graph-meta');
    if (canvas) {
      canvas.innerHTML = renderMemoryGraphSvg(g);
      canvas.querySelectorAll('[data-ask-topic]').forEach(el => {
        el.onclick = () => runAsk(el.dataset.askTopic);
      });
    }
    if (meta) {
      const entityCount = g.geniffyGraph?.nodes?.length || 0;
      const healthScore = g.memoryHealth?.health;
      const healthNote = typeof healthScore === 'number' ? ` · Memory health ${Math.round(healthScore * 100)}%` : '';
      meta.textContent = entityCount
        ? `Click any node to query Geniffy · ${entityCount} knowledge-graph entities synced${healthNote}.`
        : 'Click any node above to search your memory for that concept.';
    }
  }).catch(() => {});

  bindAddMemoryForm();
  document.querySelectorAll('[data-progress-tab]').forEach(btn => {
    btn.onclick = () => { progressTab = btn.dataset.progressTab; render(); };
  });
  document.querySelectorAll('.variant-memory').forEach(btn => {
    btn.onclick = () => {
      const m = [...mem.allActive].find(item => item.id === btn.dataset.memoryId);
      if (m) {
        btn.disabled = true;
        btn.textContent = 'Creating…';
        launchVariantForMemory(m).catch(() => { btn.disabled = false; btn.textContent = 'Variant →'; });
      }
    };
  });
  document.querySelector('#toggle-add-memory-progress').onclick = () => {
    addingMemory = !addingMemory;
    render();
  };
  document.querySelector('#refresh-geniffy-btn').onclick = async () => {
    const res = await apiJson('/api/student/memories/sync-geniffy', { method: 'POST' });
    workspace.memories = res.memories;
    mergeGeniffyStatus(res.geniffy);
    updateStorageFooter();
    render();
  };
  document.querySelector('#export-memory-btn').onclick = async () => {
    const snapshot = await apiJson('/api/student/memories/export');
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lockin-memory-${(workspace.profile?.name || 'student').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };
  document.querySelectorAll('[data-ask-chip]').forEach(btn => {
    btn.onclick = () => runAsk(btn.dataset.askChip);
  });
  document.querySelector('#ask-memory-form').onsubmit = async event => {
    event.preventDefault();
    const q = String(new FormData(event.currentTarget).get('query') || '').trim();
    if (q) await runAsk(q);
  };
  document.querySelector('#review-topic')?.addEventListener('click', () => startFocus());
  document.querySelectorAll('.review-saved-memory').forEach(btn => {
    btn.onclick = () => startQuickCheck(btn.dataset.memoryId);
  });
  document.querySelectorAll('.correct-memory').forEach(btn => {
    btn.onclick = () => { editingMemoryId = btn.dataset.memoryId; render(); };
  });
  document.querySelectorAll('.cancel-memory').forEach(btn => {
    btn.onclick = () => { editingMemoryId = null; render(); };
  });
  document.querySelectorAll('.save-memory').forEach(btn => {
    btn.onclick = async () => {
      const note = document.querySelector(`[data-memory-note="${CSS.escape(btn.dataset.memoryId)}"]`).value;
      const res = await apiJson(`/api/student/memories/${encodeURIComponent(btn.dataset.memoryId)}`, {
        method: 'PUT',
        body: JSON.stringify({ reasoning: note }),
      });
      workspace.memories = res.memories;
      memoryGraphState = null;
      mergeGeniffyStatus(res.geniffy);
      editingMemoryId = null;
      updateStorageFooter();
      render();
    };
  });
  document.querySelectorAll('.forget-memory').forEach(btn => {
    btn.onclick = async () => {
      const res = await apiJson(`/api/student/memories/${encodeURIComponent(btn.dataset.memoryId)}`, {
        method: 'DELETE',
      });
      workspace.memories = res.memories;
      memoryGraphState = null;
      mergeGeniffyStatus(res.geniffy);
      updateStorageFooter();
      render();
    };
  });
}

function renderSyllabus() {
  const overviewList = workspace.subjectsOverview || [];
  const chosenSubj = overviewList.some(o => o.subject === syllabusSubject)
    ? syllabusSubject
    : workspace.lesson.subject;
  syllabusSubject = chosenSubj;
  const meta = overviewList.find(o => o.subject === chosenSubj) || {
    level: workspace.profile.level,
    subject: chosenSubj,
    topics: [],
    completedTopics: [],
    activeTopic: '',
    completedCount: 0,
    totalTopics: 0,
  };
  const pct = meta.totalTopics ? Math.round((meta.completedCount / meta.totalTopics) * 100) : 0;

  app.innerHTML = `
    <section class="intro">
      <button class="text-button" type="button" id="syl-back-today">← Today</button>
      <p class="eyebrow" style="margin-top:10px">${escapeHtml(meta.level)} · Full Syllabus Tracker</p>
      <h1>${escapeHtml(meta.subject)} topics</h1>
      <p>Pick any chapter to focus on, mark chapters done as you finish them, or launch a live 15-question test.</p>
    </section>

    <div class="subject-bar" aria-label="Switch syllabus subject">
      ${overviewList.map(item => `
        <button type="button" class="chip syl-switch-subj ${item.subject === chosenSubj ? 'active' : ''}" data-subject="${escapeHtml(item.subject)}">
          ${escapeHtml(item.subject)} (${item.completedCount}/${item.totalTopics})
        </button>
      `).join('')}
      <button type="button" class="text-button" id="syl-add-custom" style="margin-left:auto">+ Add custom topic</button>
    </div>

    <section class="card goal-card">
      <div class="goal-top">
        <div>
          <p class="eyebrow">${escapeHtml(meta.subject)} progress</p>
          <strong>${meta.completedCount} <span style="font-size:16px;font-weight:600">/ ${meta.totalTopics} topics</span></strong>
        </div>
        <span class="tag mint">${pct}% complete</span>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
    </section>

    <div class="syllabus-browser-list">
      ${meta.topics.map(topic => {
        const isDone = meta.completedTopics.includes(topic);
        const isCurrent = meta.activeTopic === topic;
        return `
          <article class="syllabus-topic-row ${isDone ? 'done' : ''} ${isCurrent ? 'current' : ''}">
            <label class="topic-check-label">
              <input type="checkbox" class="topic-done-check" data-topic="${escapeHtml(topic)}" ${isDone ? 'checked' : ''} />
              <span>${escapeHtml(topic)} ${isCurrent ? '<span class="tag lavender" style="padding:2px 8px;font-size:11px;margin-left:6px">Current focus</span>' : ''}</span>
            </label>
            <div class="topic-row-actions">
              ${!isCurrent ? `<button type="button" class="soft-button set-active-topic-btn" data-topic="${escapeHtml(topic)}">Set as focus</button>` : ''}
              <button type="button" class="secondary topic-15q-btn" data-topic="${escapeHtml(topic)}">15-Q Test →</button>
            </div>
          </article>
        `;
      }).join('')}
    </div>
  `;

  document.querySelector('#syl-back-today').onclick = () => { setNav('today'); render(); };
  document.querySelector('#syl-add-custom').onclick = async () => {
    if (chosenSubj !== workspace.lesson.subject) {
      workspace = await apiJson('/api/student/active-subject', {
        method: 'PUT',
        body: JSON.stringify({ subject: chosenSubj }),
      });
    }
    editingLesson = true;
    render();
  };
  document.querySelectorAll('.syl-switch-subj').forEach(btn => {
    btn.onclick = () => { syllabusSubject = btn.dataset.subject; renderSyllabus(); };
  });
  document.querySelectorAll('.topic-done-check').forEach(input => {
    input.onchange = async () => {
      workspace = await apiJson('/api/student/topic-progress', {
        method: 'PUT',
        body: JSON.stringify({
          level: meta.level,
          subject: chosenSubj,
          topic: input.dataset.topic,
          completed: input.checked,
        }),
      });
      renderSyllabus();
    };
  });
  document.querySelectorAll('.set-active-topic-btn').forEach(btn => {
    btn.onclick = async () => {
      workspace = await apiJson('/api/student/active-topic', {
        method: 'PUT',
        body: JSON.stringify({ level: meta.level, subject: chosenSubj, topic: btn.dataset.topic }),
      });
      hydrateFocusFromWorkspace();
      updateStorageFooter();
      renderSyllabus();
    };
  });
  document.querySelectorAll('.topic-15q-btn').forEach(btn => {
    btn.onclick = () => {
      testSubject = chosenSubj;
      testTopic = btn.dataset.topic;
      testCustomTopic = '';
      testGenError = '';
      setNav('tests');
      render();
    };
  });
}

function renderTests() {
  const lesson = workspace.lesson;
  const overviewList = workspace.subjectsOverview || [];
  const subjects = overviewList.map(o => o.subject);
  if (!subjects.includes(testSubject)) testSubject = lesson.subject;
  const activeMeta = overviewList.find(o => o.subject === testSubject) || { topics: [], activeTopic: lesson.topic };
  const topics = activeMeta.topics || [];
  if (!testTopic || (!topics.includes(testTopic) && !testCustomTopic)) {
    testTopic = activeMeta.activeTopic || topics[0] || lesson.topic;
  }

  const gaps = currentMemories().active.filter(m => !String(m.questionId).startsWith('note-'));
  const classroomSummary = workspace.classroomSummary || { enrolledCount: 0, pendingCount: 0 };
  const lang = resolvedTutorLang();
  const geminiReady = Boolean(workspace.storage?.geminiEnabled);

  app.innerHTML = `
    <section class="intro">
      <p class="eyebrow">Practice tests · Google-grounded</p>
      <h1>15-question live tests by topic.</h1>
      <p>Choose any subject, chapter, and difficulty level—LockIN builds 15 fresh, grade-appropriate MCQs grounded via Google Search (no saved demo questions).</p>
    </section>

    <section class="card setup-form" style="margin-bottom:20px">
      <div class="session-head">
        <div>
          <p class="eyebrow" style="margin-bottom:4px">Live test generator</p>
          <h2 style="margin:0">Build your 15-question test</h2>
        </div>
        <span class="tag ${geminiReady ? 'mint' : 'peach'}">${geminiReady ? 'Google Search grounding ready' : 'Needs GEMINI_API_KEY'}</span>
      </div>

      <div class="form-columns" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px">
        <label>Subject
          <select id="test-subject-select">
            ${subjects.map(s => `<option value="${escapeHtml(s)}" ${s === testSubject ? 'selected' : ''}>${escapeHtml(s)}</option>`).join('')}
          </select>
        </label>
        <label>Topic / chapter from syllabus
          <select id="test-topic-select">
            ${topics.map(t => `<option value="${escapeHtml(t)}" ${t === testTopic && !testCustomTopic ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
          </select>
        </label>
      </div>

      <label>Or type a custom topic <span class="muted" style="font-weight:500">(optional — overrides dropdown)</span>
        <input id="test-custom-topic" maxlength="200" placeholder="e.g. Newton's Second Law numericals" value="${escapeHtml(testCustomTopic)}" />
      </label>

      <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap">
        <div>
          <p class="eyebrow" style="margin-bottom:8px">Difficulty level</p>
          <div class="diff-pills" role="group" aria-label="Test difficulty">
            ${['Easy', 'Moderate', 'Hard'].map(levelName => `
              <button type="button" class="diff-pill ${levelName.toLowerCase()} ${testDifficulty === levelName ? 'active' : ''}" data-diff="${levelName}">${levelName}</button>
            `).join('')}
          </div>
        </div>
        <div>
          <p class="eyebrow" style="margin-bottom:8px">Language</p>
          <div class="lang-switch-row" role="group" aria-label="Test language">
            ${[['English', 'English'], ['Bengali', 'বাংলা'], ['Banglish', 'Banglish']].map(([code, label]) => `
              <button type="button" class="lang-pill ${lang === code ? 'active' : ''}" data-test-lang="${code}">${label}</button>
            `).join('')}
          </div>
        </div>
      </div>

      ${!geminiReady ? `
        <div class="feedback try" style="margin:0">
          <strong>One quick setup step for live Google-grounded tests:</strong>
          <p style="margin:6px 0 0;font-size:13px">Add a free <code>GEMINI_API_KEY</code> from <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer" style="color:#5b46a8;font-weight:700">Google AI Studio</a> to your <code>.env</code> file and restart <code>server.py</code>. LockIN intentionally avoids serving fake/saved demo questions here.</p>
        </div>
      ` : ''}

      ${testGenError ? `<p class="form-error" role="alert">${escapeHtml(testGenError)}</p>` : ''}
      ${testGenStatus ? `<p class="muted" style="margin:0;font-weight:700">${escapeHtml(testGenStatus)}</p>` : ''}

      <div class="button-row" style="justify-content:flex-start">
        <button class="primary" type="button" id="generate-15q-btn" ${testGenerating ? 'disabled' : ''}>
          ${testGenerating ? 'Generating 15 questions from Google…' : `Generate 15-Question ${testDifficulty} Test →`}
        </button>
        <button class="soft-button" type="button" id="tests-browse-syllabus">Browse full syllabus</button>
      </div>
    </section>

    <div class="progress-list">
      ${gaps.length ? `
        <section class="card session-card memory-reminder">
          <p class="eyebrow">Recommended next</p>
          <h2>Danger List · Review missed traps</h2>
          <p>Practise your ${gaps.length} active remembered ${gaps.length === 1 ? 'gap' : 'gaps'} with fresh variants before taking a full 15-question test.</p>
          <button class="peach-button" type="button" id="tests-open-danger">Open 5-min Danger List →</button>
        </section>
      ` : ''}

      <section class="card session-card">
        <p class="eyebrow">Teacher-assigned tests</p>
        <h2>Classroom tests and assignments</h2>
        <p>${classroomSummary.enrolledCount ? `You are enrolled in ${classroomSummary.enrolledCount} ${classroomSummary.enrolledCount === 1 ? 'classroom' : 'classrooms'} (${classroomSummary.pendingCount} pending).` : 'Join a classroom with your teacher’s code to view assigned tests.'}</p>
        <a class="soft-button" href="student.html">Open classroom</a>
      </section>
    </div>
  `;

  document.querySelector('#test-subject-select').onchange = e => {
    testSubject = e.target.value;
    const nextMeta = overviewList.find(o => o.subject === testSubject);
    testTopic = nextMeta?.activeTopic || nextMeta?.topics?.[0] || testSubject;
    testCustomTopic = '';
    testGenError = '';
    renderTests();
  };
  document.querySelector('#test-topic-select').onchange = e => {
    testTopic = e.target.value;
    testCustomTopic = '';
  };
  document.querySelector('#test-custom-topic').oninput = e => {
    testCustomTopic = e.target.value;
  };
  document.querySelectorAll('[data-diff]').forEach(btn => {
    btn.onclick = () => { testDifficulty = btn.dataset.diff; renderTests(); };
  });
  document.querySelectorAll('[data-test-lang]').forEach(btn => {
    btn.onclick = () => { tutorLanguage = btn.dataset.testLang; renderTests(); };
  });
  document.querySelector('#tests-browse-syllabus').onclick = () => { syllabusSubject = testSubject; setNav('syllabus'); render(); };
  document.querySelector('#tests-open-danger')?.addEventListener('click', () => { dangerState = null; setNav('danger'); render(); });
  document.querySelector('#generate-15q-btn').onclick = async () => {
    const finalTopic = (testCustomTopic || testTopic || testSubject).trim();
    if (!finalTopic) return;
    testGenerating = true;
    testGenError = '';
    testGenStatus = `Fetching 15 fresh ${testDifficulty.toLowerCase()} questions on "${finalTopic}" grounded via Google Search…`;
    renderTests();
    try {
      const res = await apiJson('/api/student/tests/generate', {
        method: 'POST',
        body: JSON.stringify({
          level: workspace.profile.level,
          subject: testSubject,
          topic: finalTopic,
          difficulty: testDifficulty,
          languageMode: resolvedTutorLang(),
        }),
      });
      currentTestSources = Array.isArray(res.sources) ? res.sources : [];
      testGenerating = false;
      testGenStatus = '';
      startQuickCheck(null, false, false, res.questions || [], currentTestSources);
    } catch (err) {
      testGenerating = false;
      testGenStatus = '';
      testGenError = err.message || 'Could not generate test right now.';
      renderTests();
    }
  };
}

function render() {
  if (!workspace) return renderAuth();
  profileButton.hidden = false;
  if (editingProfile) return renderProfileEdit();
  if (editingLesson) return renderLessonEditor();
  if (activeView === 'focus') return renderFocus();
  if (activeView === 'check') return renderCheck();
  if (activeView === 'danger') return renderDangerList();
  if (activeView === 'syllabus') return renderSyllabus();
  if (activeView === 'result') return renderResult();
  if (activeView === 'progress') return renderProgress();
  if (activeView === 'tests') return renderTests();
  setNav('today');
  renderToday();
}

navButtons.forEach(button => {
  button.addEventListener('click', () => {
    if (!workspace) return;
    editingProfile = false;
    editingLesson = false;
    setNav(button.dataset.view);
    render();
  });
});

pageLinks.forEach(link => {
  link.addEventListener('click', async event => {
    if (activeView === 'focus' && focusInProgress) {
      event.preventDefault();
      clearInterval(focusTimer);
      paused = true;
      await saveFocusDraft();
      location.href = link.href;
    }
  });
});

profileButton.addEventListener('click', () => {
  if (!workspace) return;
  if (activeView === 'focus') {
    clearInterval(focusTimer);
    paused = true;
    saveFocusDraft();
    setNav('today');
  }
  editingLesson = false;
  editingProfile = true;
  render();
});

document.querySelector('#retry-memory').addEventListener('click', async () => {
  if (!workspace) return;
  const res = await apiJson('/api/student/memories/sync-geniffy', { method: 'POST' });
  workspace.memories = res.memories;
  mergeGeniffyStatus(res.geniffy);
  updateStorageFooter();
  if (activeView === 'today' || activeView === 'progress') render();
});

window.addEventListener('pagehide', () => {
  if (focusInProgress) saveFocusDraft();
});

init();
