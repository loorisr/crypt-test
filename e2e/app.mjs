// Drives the real desktop application, built with:  npx tauri build --no-bundle --features e2e
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const target = join(import.meta.dirname, '../desktop/target/release', process.platform === 'win32' ? 'coffre.exe' : 'coffre');
export const program = process.env.COFFRE ?? target;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Functions available to the scripts that run in the page. */
const HELPERS = `
  const $ = (q) => document.querySelector(q);
  const $$ = (q) => [...document.querySelectorAll(q)];
  const text = (e) => (e?.innerText ?? '').trim();
  const top = () => $$('dialog[open]').at(-1) ?? document;
  const button = (name) => [...top().querySelectorAll('button')].find((b) => !b.disabled && (b.title === name || text(b) === name));
  const field = (label) => { const l = [...top().querySelectorAll('label')].find((l) => text(l) === label); return l && document.getElementById(l.htmlFor); };
  const item = (name) => $$('.folder .open').find((b) => b.querySelector('.name').textContent === name);
`;

export async function start(args = [], env = process.env) {
  const child = spawn(program, args, { env, stdio: ['pipe', 'pipe', process.env.VERBOSE ? 'inherit' : 'ignore'] });
  const waiting = new Map();
  let last = 0;
  let over = false;
  const exited = new Promise((resolve) => child.on('exit', (code) => {
    over = true;
    for (const { reject } of waiting.values()) reject(new Error(`the application stopped (${code})`));
    resolve(code);
  }));
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', (line) => {
    const answer = line && JSON.parse(line);
    waiting.get(answer?.id)?.resolve(answer);
    waiting.delete(answer?.id);
  });
  const order = (what) => child.stdin.write(`${JSON.stringify(what)}\n`);

  /** Runs a function in the page and returns its value. It must not be asynchronous. */
  const run = async (script, ...values) => {
    if (over) throw new Error('the application is not running');
    const id = ++last;
    const code = `(() => { const id = ${id}; try { ${HELPERS} return { id, value: (${script})(...${JSON.stringify(values)}) }; } catch (e) { return { id, error: String(e) }; } })()`;
    const answer = await new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      order({ run: code });
      setTimeout(() => reject(new Error('the page does not answer')), 5000).unref();
    });
    if (answer.error) throw new Error(answer.error);
    return answer.value;
  };
  /** Waits until the function returns something. */
  const until = async (what, script, ...values) => {
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(60)) {
      const value = await run(script, ...values);
      if (value) return value;
    }
    throw new Error(`nothing came: ${what}\n${await run(() => document.body.innerText.slice(0, 600))}`);
  };
  const click = (name) => until(`button "${name}"`, (n) => { const b = button(n); b?.click(); return !!b; }, name);
  const see = (words) => until(`"${words}"`, (w) => document.body.innerText.includes(w), words);
  const fill = (label, value) => until(`field "${label}"`, (l, v) => {
    const f = field(l);
    if (!f) return false;
    if (f.type === 'checkbox') f.checked = v;
    else f.value = v;
    return true;
  }, label, value);
  // What is asked before the page is there gets lost.
  for (const end = Date.now() + 20_000; ; ) {
    const ready = run(() => document.readyState === 'complete' && !!$('#app *')).catch((error) => {
      if (over || Date.now() > end) throw error;
    });
    if (await Promise.race([ready, sleep(500)])) break;
  }

  return {
    pid: child.pid,
    run, until, click, see, fill, exited,
    /** Opens a file or a folder of the list. */
    enter: (name) => until(`"${name}" in the list`, (n) => { const i = item(n); i?.click(); return !!i; }, name),
    names: () => run(() => $$('.folder .name').map((n) => n.textContent)),
    /** What the next file dialog answers; null to cancel. */
    choose: (paths) => order({ files: paths && [paths].flat() }),
    drop: (paths) => order({ drop: [paths].flat() }),
    /** Crashes the page, as a fault of the web engine would, and waits for the next one. */
    async crash() {
      const back = async () => {
        const said = () => document.body.innerText.includes('arrêté brusquement');
        // There is no page to answer for a moment.
        for (const end = Date.now() + 15_000; !(await Promise.race([run(said).catch(() => false), sleep(700)])); ) {
          if (Date.now() > end) throw new Error('the page did not come back');
        }
      };
      if (process.platform === 'win32') {
        order('crash');
        return back();
      }
      const all = execFileSync('ps', ['-eo', 'pid,ppid,comm']).toString().split('\n').map((l) => l.trim().split(/\s+/));
      const below = (parent) => all.filter(([, ppid]) => ppid === String(parent)).flatMap((l) => [l, ...below(l[0])]);
      const [page] = below(child.pid).find(([, , name]) => name.startsWith('WebKitWebP'));
      process.kill(Number(page), 'SIGABRT');
      return back();
    },
    async close() {
      child.stdin.end();
      return Promise.race([exited, sleep(8000).then(() => { child.kill('SIGKILL'); throw new Error('the application did not close'); })]);
    },
  };
}
