// Запускает Python (Pyodide) в отдельном потоке, чтобы бесконечный цикл
// не вешал страницу: главный скрипт может просто остановить этот поток.
importScripts("https://cdn.jsdelivr.net/pyodide/v0.26.4/full/pyodide.js");

let py = null;
let lines = [];

const ready = loadPyodide({
  stdout: (s) => lines.push(s),
  stderr: (s) => lines.push(s)
}).then((p) => {
  py = p;
  postMessage({ type: "ready" });
}).catch((err) => {
  postMessage({ type: "fatal", error: String(err && err.message || err) });
});

onmessage = async (e) => {
  await ready;
  if (!py) return;
  lines = [];
  let error = null;
  try {
    await py.runPythonAsync(e.data.code, { globals: py.toPy({}) });
  } catch (err) {
    error = String((err && err.message) || err);
  }
  postMessage({ type: "result", output: lines.join("\n"), error });
};
