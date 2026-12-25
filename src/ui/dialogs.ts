import { VaultError } from '../core/errors.ts';
import { h, icon, type IconName } from './dom.ts';

const open = new Set<HTMLDialogElement>();

let running = 0;
/** Something that must not be interrupted is in progress. */
export const isWorking = () => running > 0;

/** Closes everything on lock, as if the user had cancelled. */
export function closeAllDialogs(): void {
  for (const dialog of open) dialog.close();
}

function show(dialog: HTMLDialogElement): Promise<string> {
  document.body.append(dialog);
  open.add(dialog);
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      open.delete(dialog);
      dialog.remove();
      resolve(dialog.returnValue);
    });
  });
}

const cancelled = () => new VaultError('aborted', 'Opération annulée.');
export const isCancel = (error: unknown) => error instanceof VaultError && error.code === 'aborted';

export async function notify(title: string, message: string): Promise<void> {
  const ok = h('button', { className: 'primary', textContent: 'Fermer' });
  const dialog = h('dialog', null, h('h2', null, title), h('p', null, message), h('div', { className: 'actions' }, ok));
  ok.onclick = () => dialog.close();
  await show(dialog);
}

export async function confirm(title: string, message: string, action: string, danger = false): Promise<void> {
  const no = h('button', { textContent: 'Annuler' });
  const yes = h('button', { className: danger ? 'danger' : 'primary', textContent: action });
  const dialog = h('dialog', null, h('h2', null, title), h('p', null, message), h('div', { className: 'actions' }, no, yes));
  no.onclick = () => dialog.close();
  yes.onclick = () => dialog.close('yes');
  if ((await show(dialog)) !== 'yes') throw cancelled();
}

export interface Field {
  name: string;
  label: string;
  kind?: 'text' | 'password' | 'checkbox' | 'select';
  value?: string;
  options?: { value: string; label: string }[];
  hint?: string;
  /** Comments on what is typed, as it is typed; null to say nothing. */
  judge?: (value: string) => Promise<Verdict | null>;
}

export interface Verdict {
  text: string;
  /** From 0, bad, to 3. */
  level: number;
}

/** Bar and text under a field. */
function verdictOf(input: HTMLInputElement | HTMLSelectElement, judge: NonNullable<Field['judge']>): HTMLElement {
  const text = h('small', { role: 'status' });
  const box = h('div', { className: 'verdict' }, h('div', { className: 'bar' }, h('i'), h('i'), h('i'), h('i')), text);
  let timer = 0;
  const update = async () => {
    const { value } = input;
    const verdict = await judge(value).catch(() => null);
    if (value !== input.value) return;
    box.dataset.level = verdict ? String(verdict.level) : '';
    text.textContent = verdict?.text ?? '';
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = window.setTimeout(update, 150);
  });
  void update();
  return box;
}

interface FormOptions<T> {
  title: string;
  intro?: string;
  /** Shown before the fields. */
  content?: HTMLElement;
  fields: Field[];
  action: string;
  /** Label of the button that gives up. */
  dismiss?: string;
  /** Runs while the form is still open; what it throws is shown in the form, which the user can correct. */
  submit(values: Record<string, string>): Promise<T> | T;
}

/** Opens a form and resolves with what `submit` returned, or rejects when the user cancels. */
export async function form<T>({ title, intro, content, fields, action, dismiss = 'Annuler', submit }: FormOptions<T>): Promise<T> {
  const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const rows = fields.map((f) => {
    const id = `field-${f.name}`;
    const hint = f.hint ? h('small', { id: `${id}-hint` }, f.hint) : null;
    const input =
      f.kind === 'select'
        ? h('select', { id }, ...f.options!.map((o) => h('option', { value: o.value }, o.label)))
        // autocomplete off: browsers keep what is typed in ordinary fields on the disk.
        : h('input', { id, type: f.kind ?? 'text', autocomplete: 'off', spellcheck: false, autocapitalize: 'off' });
    if (f.value !== undefined) input.value = f.value;
    if (hint) input.setAttribute('aria-describedby', hint.id);
    inputs.set(f.name, input);
    if (f.kind === 'checkbox') return h('div', { className: 'check' }, input, h('label', { htmlFor: id }, f.label), hint);
    return h('div', { className: 'field' }, h('label', { htmlFor: id }, f.label), input, f.judge && verdictOf(input, f.judge), hint);
  });
  const error = h('p', { className: 'error', role: 'alert', hidden: true });
  const cancel = h('button', { type: 'button', textContent: dismiss });
  const ok = h('button', { className: 'primary', textContent: action });
  const body = h('form', null, h('h2', null, title), intro && h('p', null, intro), content, ...rows, error, h('div', { className: 'actions' }, cancel, ok));
  const dialog = h('dialog', null, body);

  let result: { value: T } | undefined;
  let working = false;
  cancel.onclick = () => dialog.close();
  dialog.oncancel = (e) => {
    if (working) e.preventDefault();
  };
  body.oninput = () => (error.hidden = true);
  body.onsubmit = async (e) => {
    e.preventDefault();
    if (working) return;
    working = true;
    running++;
    error.hidden = true;
    ok.disabled = cancel.disabled = true;
    ok.setAttribute('aria-busy', 'true');
    try {
      const values = Object.fromEntries(
        [...inputs].map(([name, i]) => [name, i instanceof HTMLInputElement && i.type === 'checkbox' ? (i.checked ? 'on' : '') : i.value]),
      );
      result = { value: await submit(values) };
      dialog.close();
    } catch (err) {
      error.textContent = (err as Error).message;
      error.hidden = false;
      const first = inputs.values().next().value;
      if (first instanceof HTMLInputElement && first.type !== 'checkbox') first.select();
    } finally {
      working = false;
      running--;
      ok.disabled = cancel.disabled = false;
      ok.removeAttribute('aria-busy');
    }
  };
  const closed = show(dialog);
  const first = inputs.values().next().value;
  if (first instanceof HTMLInputElement && first.type === 'text') first.select();
  await closed;
  for (const input of inputs.values()) input.value = '';
  if (!result) throw cancelled();
  return result.value;
}

export interface MenuItem {
  label: string;
  icon?: IconName;
  danger?: boolean;
  run(): unknown;
}

/** Action list, usable with a thumb as well as with a mouse. */
export async function menu(title: string, items: (MenuItem | false | null | undefined)[]): Promise<void> {
  const dialog = h('dialog', { className: 'sheet', aria: { label: title } }, h('h2', null, title));
  let chosen: MenuItem | undefined;
  for (const item of items) {
    if (!item) continue;
    const button = h('button', { className: item.danger ? 'danger-text' : '' }, item.icon && icon(item.icon), item.label);
    button.onclick = () => {
      chosen = item;
      dialog.close();
    };
    dialog.append(button);
  }
  dialog.onclick = (e) => {
    if (e.target === dialog) dialog.close();
  };
  await show(dialog);
  await chosen?.run();
}

export interface Progress {
  signal: AbortSignal;
  /** `fraction` is between 0 and 1, or null when unknown. */
  report(fraction: number | null, detail: string): void;
}

export async function withProgress<T>(title: string, work: (progress: Progress) => Promise<T>, cancellable = true): Promise<T> {
  const abort = new AbortController();
  const bar = h('progress');
  const detail = h('p', { className: 'detail' });
  const cancel = h('button', { textContent: 'Annuler' });
  cancel.onclick = () => {
    cancel.disabled = true;
    abort.abort();
  };
  const dialog = h('dialog', null, h('h2', null, title), bar, detail, cancellable && h('div', { className: 'actions' }, cancel));
  dialog.oncancel = (e) => e.preventDefault();
  void show(dialog);
  running++;
  try {
    return await work({
      signal: abort.signal,
      report(fraction, text) {
        if (fraction === null) bar.removeAttribute('value');
        else bar.value = fraction;
        detail.textContent = text;
      },
    });
  } finally {
    running--;
    dialog.close();
  }
}
