(() => {
  "use strict";

  const LESSONS = window.SPS_LESSONS || [];
  const CFG = window.SPS_CONFIG || {};
  const MARK = "§§STEPPYSTEP§§";
  const $ = (s, r = document) => r.querySelector(s);
  const app = $("#app");

  /* ---------- хранилище (может быть недоступно, поэтому try/catch) ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }
  };
  let progress = store.get("sps_progress", {});
  let drafts = store.get("sps_drafts", {});
  const chats = {}; // история чата по урокам (только в памяти)

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const doneCount = () => LESSONS.filter((l) => progress[l.id]).length;

  /* ---------- Python в отдельном потоке ---------- */
  let worker = null;
  let workerReady = null;
  let pending = null;
  let pyLoaded = false;

  function startWorker() {
    pyLoaded = false;
    worker = new Worker("py-worker.js");
    workerReady = new Promise((resolve) => {
      worker.onmessage = (e) => {
        const d = e.data;
        if (d.type === "ready") { pyLoaded = true; resolve(true); }
        else if (d.type === "fatal") resolve(false);
        else if (d.type === "result" && pending) { const p = pending; pending = null; p(d); }
      };
    });
  }

  async function runPython(code, timeoutMs = 8000) {
    if (!worker) startWorker();
    const ok = await workerReady;
    if (!ok) return { output: "", error: "LOAD_FAILED" };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        worker.terminate(); worker = null; pending = null;
        startWorker(); // подготовим новый поток заранее
        resolve({ output: "", error: "TIMEOUT" });
      }, timeoutMs);
      pending = (r) => { clearTimeout(timer); resolve(r); };
      worker.postMessage({ code });
    });
  }

  function cleanError(err) {
    const ls = String(err).split("\n");
    const i = ls.findIndex((l) => l.includes('File "<exec>"'));
    if (i < 0) return ls.filter((l) => l.trim()).slice(-3).join("\n");
    return ls.slice(i).filter((l) => !l.includes("/lib/python") && !l.includes("pyodide")).join("\n").trim();
  }

  function errorLine(err) {
    const m = String(err).match(/File "<exec>", line (\d+)/);
    return m ? Number(m[1]) : null;
  }

  /* ---------- проверка решения ---------- */
  const norm = (s) => String(s).split("\n").map((l) => l.replace(/\s+$/, "")).join("\n").trim();

  async function checkLesson(lesson, code) {
    for (const t of lesson.tests) {
      const src = t.run ? `${code}\nprint("${MARK}")\n${t.run}` : code;
      const r = await runPython(src);
      if (r.error === "TIMEOUT") return { ok: false, msg: "Программа работает слишком долго. Возможно, в ней бесконечный цикл." };
      if (r.error === "LOAD_FAILED") return { ok: false, msg: "Не удалось загрузить Python. Проверь интернет и обнови страницу." };
      if (r.error) return { ok: false, msg: "В коде есть ошибка, поэтому проверка не прошла.", error: r.error };
      let got = r.output;
      if (t.run) got = got.slice(got.lastIndexOf(MARK) + MARK.length);
      if (norm(got) !== norm(t.expect)) {
        return {
          ok: false,
          msg: t.run
            ? `Проверка <code>${esc(t.run)}</code>: ожидалось «${esc(t.expect)}», а получилось «${esc(norm(got)) || "ничего"}».`
            : `Ожидалось, что программа выведет «${esc(t.expect)}», а она вывела «${esc(norm(got)) || "ничего"}».`
        };
      }
    }
    return { ok: true };
  }

  /* ---------- разбор ошибок без ИИ (демо-режим) ---------- */
  function explainError(err) {
    const e = String(err);
    const line = errorLine(e);
    const where = line ? ` Посмотри на строку ${line}.` : "";
    let m;
    if (/IndentationError/.test(e)) return "Это ошибка отступов: Python определяет вложенность по пробелам в начале строки. После двоеточия следующая строка должна сдвигаться на 4 пробела." + where;
    if (/SyntaxError/.test(e)) return "Python не смог понять запись: так бывает, если забыта скобка, кавычка или двоеточие после if/for/def." + where + " Проверь, что каждая открытая скобка и кавычка закрыта.";
    if ((m = e.match(/NameError: name '(.+?)' is not defined/))) return `Python не знает имени «${m[1]}». Либо оно написано с опечаткой, либо переменную ещё не создали до этой строки. Помни, что большие и маленькие буквы различаются.` + where;
    if (/TypeError/.test(e)) return "Типы значений не подходят друг другу, например складываются число и текст, или функции передали не то количество значений." + where;
    if (/ZeroDivisionError/.test(e)) return "В программе происходит деление на ноль, а так делать нельзя." + where;
    if (/IndexError/.test(e)) return "Ты обращаешься к элементу списка, которого нет. Помни, что счёт начинается с нуля, а последний индекс на единицу меньше длины." + where;
    if (/ValueError/.test(e)) return "Значение подходит по типу, но не по смыслу, например текст «abc» нельзя превратить в число." + where;
    return "Python сообщает об ошибке. Прочитай последнюю строку сообщения: в ней коротко сказано, что пошло не так." + where;
  }

  /* ---------- ИИ-наставник ---------- */
  async function askMentor(lesson, history, ctx) {
    if (!CFG.aiEndpoint) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch(CFG.aiEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: history.slice(-8),
          lesson: { title: lesson.title, task: lesson.task.replace(/<[^>]+>/g, "") },
          code: ctx.code, output: ctx.output, error: ctx.error
        }),
        signal: ctrl.signal
      });
      if (!res.ok) throw new Error("bad status " + res.status);
      const data = await res.json();
      return data.reply || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function chatHtml(text) {
    let h = esc(text);
    h = h.replace(/```(?:python)?\n?([\s\S]*?)```/g, (_, c) => `<pre>${c.trim()}</pre>`);
    h = h.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    return h.replace(/\n/g, "<br>").replace(/<\/pre><br>/g, "</pre>").replace(/<br><pre>/g, "<pre>");
  }

  /* ---------- шапка ---------- */
  function renderTop() {
    const n = doneCount(), t = LESSONS.length;
    $("#topProgress").innerHTML =
      `<span>${n} из ${t} уроков</span><span class="bar"><i style="width:${t ? (n / t) * 100 : 0}%"></i></span>`;
  }

  /* ---------- главная ---------- */
  function renderHome() {
    const next = LESSONS.find((l) => !progress[l.id]) || LESSONS[0];
    const started = doneCount() > 0;
    app.innerHTML = `
      <section class="hero">
        <div class="hero-text">
          <p class="eyebrow">Python для новичков</p>
          <h1>Учим Python <span>шаг за шагом</span></h1>
          <p class="lead">Короткие уроки, запуск кода прямо в браузере и ИИ-наставник, который подсказывает, а не решает за тебя.</p>
          <a class="btn primary big" href="#/lesson/${next.id}">${started ? "Продолжить: " + esc(next.title) : "Начать с первого урока"}</a>
        </div>
        <div class="hero-card" aria-hidden="true">
          <div class="dots"><i></i><i></i><i></i></div>
<pre><span class="k">def</span> <span class="f">step</span>(n):
    <span class="k">for</span> i <span class="k">in</span> <span class="f">range</span>(n):
        <span class="f">print</span>(<span class="s">"шаг"</span>, i + 1)

<span class="f">step</span>(<span class="n">3</span>)</pre>
        </div>
      </section>

      <section class="how">
        <div><b>1</b><h3>Читай</h3><p>Коротко и без лишней теории.</p></div>
        <div><b>2</b><h3>Пиши код</h3><p>Задание и редактор на одной странице.</p></div>
        <div><b>3</b><h3>Спрашивай</h3><p>Наставник даёт подсказки, а не готовый ответ.</p></div>
      </section>

      <section class="lessons">
        <h2>Уроки</h2>
        <div class="grid">
          ${LESSONS.map((l) => `
            <a class="card ${progress[l.id] ? "done" : ""}" href="#/lesson/${l.id}">
              <span class="num">${progress[l.id] ? "✓" : l.id}</span>
              <h3>${esc(l.title)}</h3>
              <p>${esc(l.short)}</p>
              <small>≈ ${l.minutes} мин</small>
            </a>`).join("")}
        </div>
      </section>`;
  }

  /* ---------- урок ---------- */
  function renderLesson(id) {
    const lesson = LESSONS.find((l) => l.id === id);
    if (!lesson) { location.hash = "#/"; return; }
    const idx = LESSONS.indexOf(lesson);
    const prev = LESSONS[idx - 1], next = LESSONS[idx + 1];
    const chat = (chats[id] = chats[id] || []);
    let hintLevel = 0;
    let busy = false;
    let lastRun = { output: "", error: "" };

    app.innerHTML = `
      <div class="lesson">
        <aside class="left">
          <a class="back" href="#/">← Все уроки</a>
          <p class="eyebrow">Урок ${lesson.id} из ${LESSONS.length}</p>
          <h1>${esc(lesson.title)}</h1>
          <div class="theory">${lesson.theory}</div>
          <div class="task"><b>Задание</b><p>${lesson.task}</p></div>
          <nav class="pager">
            ${prev ? `<a class="btn" href="#/lesson/${prev.id}">← ${esc(prev.title)}</a>` : "<span></span>"}
            ${next ? `<a class="btn" href="#/lesson/${next.id}">${esc(next.title)} →</a>` : "<span></span>"}
          </nav>
        </aside>

        <section class="right">
          <div class="panel">
            <div class="panel-head">
              <span>main.py</span>
              <div class="actions">
                <button class="btn ghost" id="reset" type="button">Сбросить</button>
                <button class="btn" id="run" type="button">▶ Запустить</button>
                <button class="btn primary" id="check" type="button">Проверить</button>
              </div>
            </div>
            <textarea id="code" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="Редактор кода"></textarea>
            <div class="hint-line">Ctrl+Enter — запуск, Tab — отступ</div>
          </div>

          <div class="panel">
            <div class="panel-head"><span>Результат</span></div>
            <pre id="out" class="out" aria-live="polite">Нажми «Запустить», чтобы увидеть результат.</pre>
            <div id="verdict" class="verdict" hidden></div>
          </div>

          <div class="panel chat">
            <div class="panel-head">
              <span>Наставник${CFG.aiEndpoint ? "" : " (демо-режим)"}</span>
            </div>
            <div id="msgs" class="msgs" aria-live="polite"></div>
            <div class="quick">
              <button class="chip" id="qHint" type="button">Дай подсказку</button>
              <button class="chip" id="qErr" type="button">Объясни ошибку</button>
              <button class="chip" id="qIdea" type="button">Не понимаю задание</button>
            </div>
            <form id="chatForm" class="chat-form" autocomplete="off">
              <input id="chatInput" type="text" maxlength="500" placeholder="Задай вопрос наставнику…" aria-label="Вопрос наставнику">
              <button class="btn primary" type="submit">Отправить</button>
            </form>
          </div>
        </section>
      </div>`;

    const code = $("#code"), out = $("#out"), verdict = $("#verdict"), msgs = $("#msgs");
    code.value = drafts[id] != null ? drafts[id] : lesson.starter;

    /* редактор: Tab и автоотступ */
    code.addEventListener("input", () => { drafts[id] = code.value; store.set("sps_drafts", drafts); });
    code.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        e.preventDefault();
        const s = code.selectionStart, en = code.selectionEnd;
        code.setRangeText("    ", s, en, "end");
        code.dispatchEvent(new Event("input"));
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault(); run();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const s = code.selectionStart;
        const before = code.value.slice(0, s);
        const line = before.slice(before.lastIndexOf("\n") + 1);
        let indent = (line.match(/^ */) || [""])[0];
        if (/:\s*$/.test(line)) indent += "    ";
        code.setRangeText("\n" + indent, s, code.selectionEnd, "end");
        code.dispatchEvent(new Event("input"));
      }
    });

    /* сообщения чата */
    function addMsg(who, text, html) {
      chat.push({ role: who === "me" ? "user" : "assistant", content: text });
      appendBubble(who, html != null ? html : chatHtml(text));
    }
    function appendBubble(who, html) {
      const d = document.createElement("div");
      d.className = "bubble " + who;
      d.innerHTML = html;
      msgs.appendChild(d);
      msgs.scrollTop = msgs.scrollHeight;
      return d;
    }
    if (chat.length) chat.forEach((m) => appendBubble(m.role === "user" ? "me" : "bot", chatHtml(m.content)));
    else addMsg("bot", "Привет! Я наставник. Попробуй выполнить задание сам, а если застрянешь, нажми «Дай подсказку» или задай вопрос. Готовое решение я не дам, но помогу найти его самому.");

    function setBusy(b) {
      busy = b;
      app.querySelectorAll("button").forEach((el) => { if (el.id === "run" || el.id === "check") el.disabled = b; });
    }

    function showOutput(r) {
      lastRun = { output: r.output || "", error: r.error && r.error !== "TIMEOUT" && r.error !== "LOAD_FAILED" ? cleanError(r.error) : "" };
      out.classList.remove("err");
      if (r.error === "TIMEOUT") { out.textContent = "Программа выполняется слишком долго. Возможно, в ней бесконечный цикл."; out.classList.add("err"); lastRun.error = "TimeoutError: программа не завершилась за 8 секунд (возможно, бесконечный цикл)"; }
      else if (r.error === "LOAD_FAILED") { out.textContent = "Не удалось загрузить Python. Проверь интернет и обнови страницу."; out.classList.add("err"); }
      else if (r.error) { out.textContent = (r.output ? r.output + "\n" : "") + cleanError(r.error); out.classList.add("err"); }
      else out.textContent = r.output || "(программа ничего не вывела)";
    }

    async function run() {
      if (busy) return;
      setBusy(true); verdict.hidden = true;
      out.classList.remove("err"); out.textContent = pyLoaded ? "Выполняю…" : "Загружаю Python (первый раз чуть дольше)…";
      const r = await runPython(code.value);
      showOutput(r);
      setBusy(false);
    }

    async function check() {
      if (busy) return;
      setBusy(true); verdict.hidden = true;
      out.classList.remove("err"); out.textContent = pyLoaded ? "Проверяю…" : "Загружаю Python (первый раз чуть дольше)…";
      const plain = await runPython(code.value);
      showOutput(plain);
      const res = plain.error ? { ok: false, msg: plain.error === "TIMEOUT" ? "Программа работает слишком долго." : "В коде есть ошибка, исправь её и проверь снова." } : await checkLesson(lesson, code.value);
      verdict.hidden = false;
      verdict.className = "verdict " + (res.ok ? "ok" : "bad");
      if (res.ok) {
        progress[id] = true; store.set("sps_progress", progress); renderTop();
        verdict.innerHTML = `<b>Верно!</b> Урок пройден. ${next ? `<a class="btn primary" href="#/lesson/${next.id}">Следующий урок →</a>` : "Ты прошёл все уроки, отличная работа!"}`;
      } else {
        verdict.innerHTML = `<b>Пока не то.</b> ${res.msg}${res.error ? `<pre>${esc(cleanError(res.error))}</pre>` : ""}`;
      }
      setBusy(false);
    }

    async function ask(text, kind) {
      if (!text) return;
      addMsg("me", text);
      const wait = appendBubble("bot", '<span class="typing"><i></i><i></i><i></i></span>');
      let reply = await askMentor(lesson, chat, { code: code.value, output: lastRun.output, error: lastRun.error });
      if (reply == null) {
        if (kind === "err") reply = lastRun.error ? explainError(lastRun.error) : "Сейчас ошибки нет. Запусти код, и если Python что-то не поймёт, я объясню сообщение.";
        else if (kind === "idea") reply = "Давай разберём по шагам: 1) что дано, 2) что должно получиться в итоге, 3) какие команды из теории для этого нужны. Начни с самого первого шага и запусти код, а я посмотрю, что получилось.";
        else if (kind === "hint" || /подсказ|помоги|не знаю|не получается/i.test(text)) { reply = lesson.hints[Math.min(hintLevel, lesson.hints.length - 1)]; hintLevel++; }
        else reply = "Я пока в демо-режиме и могу только давать подсказки и объяснять ошибки. Нажми «Дай подсказку» или «Объясни ошибку».";
        chat.push({ role: "assistant", content: reply });
        wait.innerHTML = chatHtml(reply);
      } else {
        chat.push({ role: "assistant", content: reply });
        wait.innerHTML = chatHtml(reply);
      }
      msgs.scrollTop = msgs.scrollHeight;
    }

    $("#run").addEventListener("click", run);
    $("#check").addEventListener("click", check);
    $("#reset").addEventListener("click", () => {
      if (!confirm("Вернуть заготовку? Твой код в редакторе будет заменён.")) return;
      code.value = lesson.starter; code.dispatchEvent(new Event("input"));
      out.classList.remove("err"); out.textContent = "Нажми «Запустить», чтобы увидеть результат."; verdict.hidden = true;
    });
    $("#qHint").addEventListener("click", () => ask("Дай подсказку", "hint"));
    $("#qErr").addEventListener("click", () => ask("Объясни ошибку", "err"));
    $("#qIdea").addEventListener("click", () => ask("Не понимаю задание", "idea"));
    $("#chatForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const inp = $("#chatInput"); const t = inp.value.trim(); inp.value = "";
      ask(t, "free");
    });
  }

  /* ---------- маршрутизация ---------- */
  function route() {
    const m = location.hash.match(/^#\/lesson\/(\d+)/);
    if (m) renderLesson(Number(m[1])); else renderHome();
    renderTop();
    window.scrollTo(0, 0);
    // подгружаем Python заранее, пока человек читает
    if (!worker) startWorker();
  }

  window.addEventListener("hashchange", route);
  route();
})();
