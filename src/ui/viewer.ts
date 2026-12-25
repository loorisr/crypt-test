import { looksLikeArchive } from '../archive/archive.ts';
import { nameOf } from '../core/paths.ts';
import { readAll, type Bytes, type Source } from '../core/source.ts';
import type { Playback } from '../media/player.ts';
import { h, type IconName } from './dom.ts';
import { form } from './dialogs.ts';

type Kind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'archive' | 'other';

const IMAGES: Record<string, string> = {
  jpg: 'jpeg', jpeg: 'jpeg', jfif: 'jpeg', png: 'png', gif: 'gif', webp: 'webp', avif: 'avif', bmp: 'bmp',
  svg: 'svg+xml', ico: 'x-icon', heic: 'heic', heif: 'heif', tif: 'tiff', tiff: 'tiff',
};
const EXTENSIONS: [Kind, RegExp][] = [
  ['image', new RegExp(`\\.(${Object.keys(IMAGES).join('|')})$`, 'i')],
  ['video', /\.(mp4|m4v|mov|webm|mkv)$/i],
  ['audio', /\.(mp3|m4a|m4b|aac|ogg|oga|opus|flac|wav)$/i],
  ['pdf', /\.pdf$/i],
  ['text', /\.(txt|md|csv|tsv|json|xml|ya?ml|toml|log|ini|conf|cfg|env|html?|css|js|ts|py|sh|bat|ps1|c|h|cpp|rs|go|java|sql|srt|vtt)$/i],
];

export function kindOf(name: string): Kind {
  if (looksLikeArchive(name)) return 'archive';
  return EXTENSIONS.find(([, re]) => re.test(name))?.[0] ?? 'other';
}

export const iconOf = (name: string): IconName =>
  ({ image: 'image', video: 'play', audio: 'play', archive: 'archive', pdf: 'file', text: 'file', other: 'file' } as const)[kindOf(name)];

const IMAGE_LIMIT = 100e6;
const PDF_LIMIT = 300e6;
/** Pixels. Safari on iPhone shows nothing above this. */
const MAX_CANVAS = 16e6;
const TEXT_LIMIT = 2 * 1024 * 1024;

class NoPreview extends Error {}

export interface View {
  element: HTMLElement;
  playing(): boolean;
  close(): void;
}

/** Shows a file in `host`. Decrypted data only ever goes to memory: no Blob, no address the browser could cache. */
export async function preview(path: string, source: Source): Promise<View> {
  const name = nameOf(path);
  switch (kindOf(name)) {
    case 'image':
      return image(name, source);
    case 'video':
    case 'audio':
      return media(name, source);
    case 'pdf':
      return pdf(source);
    case 'text':
      return text(source);
    default: {
      // No known extension: show it if it reads like text.
      const head = await source.read(0, Math.min(4096, source.size));
      if (head.includes(0) || !isUtf8(head, head.length < source.size)) throw new NoPreview('Pas d’aperçu pour ce type de fichier.');
      return text(source);
    }
  }
}

const still = (element: HTMLElement, close = () => element.remove()): View => ({ element, playing: () => false, close });

function toDataUrl(type: string, bytes: Bytes): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(binary)}`;
}

async function image(name: string, source: Source): Promise<View> {
  if (source.size > IMAGE_LIMIT) throw new NoPreview('Image trop volumineuse pour être affichée.');
  const type = `image/${IMAGES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()]}`;
  const data = await readAll(source);
  // Chromium moves the content of large <img> to a temporary file. ImageDecoder keeps everything in memory.
  if ('ImageDecoder' in window && (await ImageDecoder.isTypeSupported(type))) return decodedImage(name, type, data);

  // SVG, and browsers without ImageDecoder. In an <img>, an SVG can neither run scripts nor load anything.
  const img = h('img', { alt: name, src: toDataUrl(type, data) });
  try {
    await img.decode();
  } catch {
    throw new NoPreview('Ce navigateur ne sait pas afficher cette image.');
  }
  return still(img, () => {
    img.removeAttribute('src');
    img.remove();
  });
}

async function decodedImage(name: string, type: string, data: Bytes): Promise<View> {
  const decoder = new ImageDecoder({ type, data });
  const canvas = h('canvas', { role: 'img', aria: { label: name } });
  const context = canvas.getContext('2d')!;
  const show = async (frameIndex: number): Promise<number> => {
    const { image } = await decoder.decode({ frameIndex });
    const { displayWidth: width, displayHeight: height } = image;
    const scale = Math.min(1, Math.sqrt(MAX_CANVAS / (width * height)));
    canvas.width = Math.floor(width * scale);
    canvas.height = Math.floor(height * scale);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const duration = (image.duration ?? 0) / 1000;
    image.close();
    return duration;
  };

  let timer = 0;
  let closed = false;
  try {
    await decoder.tracks.ready;
    let wait = await show(0);
    await decoder.completed;
    const count = decoder.tracks.selectedTrack?.frameCount ?? 1;
    const next = (index: number) => {
      timer = window.setTimeout(async () => {
        if (closed) return;
        wait = await show(index).catch(() => 0);
        if (!closed && wait) next((index + 1) % count);
      }, Math.max(wait, 20));
    };
    if (count > 1) next(1);
  } catch {
    decoder.close();
    throw new NoPreview('Ce navigateur ne sait pas afficher cette image.');
  }
  return still(canvas, () => {
    closed = true;
    clearTimeout(timer);
    decoder.close();
    canvas.width = canvas.height = 0;
    canvas.remove();
  });
}

async function media(name: string, source: Source): Promise<View> {
  const { play, UnsupportedMedia } = await import('../media/player.ts');
  const video = kindOf(name) === 'video';
  const element = h(video ? 'video' : 'audio', { controls: true, autoplay: true, aria: { label: name } });
  element.setAttribute('playsinline', '');
  element.setAttribute('controlslist', 'nodownload noremoteplayback');
  const note = h('p', { className: 'note', role: 'status' });
  let playback: Playback;
  try {
    playback = await play(source, element, () => {
      note.textContent = 'La lecture s’est arrêtée : fichier endommagé ou format mal pris en charge.';
    });
  } catch (error) {
    if (error instanceof UnsupportedMedia) throw new NoPreview('Ce navigateur ne sait pas lire ce format.');
    throw error;
  }
  if (playback.silent) note.textContent = 'Le son de cette vidéo n’est pas pris en charge ici.';
  const box = h('div', { className: 'media' }, element, note);
  return {
    element: box,
    playing: () => !element.paused && !element.ended,
    close() {
      playback.stop();
      box.remove();
    },
  };
}

const isUtf8 = (bytes: Bytes, cut: boolean): boolean => {
  try {
    // stream: a character may be cut at the end of a sample
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
    return true;
  } catch {
    return false;
  }
};

async function text(source: Source): Promise<View> {
  const bytes = await source.read(0, Math.min(TEXT_LIMIT, source.size));
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const label = utf16 ? 'utf-16le' : isUtf8(bytes, bytes.length < source.size) ? 'utf-8' : 'windows-1252';
  const pre = h('pre', { tabIndex: 0, textContent: new TextDecoder(label).decode(bytes) });
  if (source.size > TEXT_LIMIT) pre.append(h('p', { className: 'note' }, 'Seuls les 2 premiers mégaoctets sont affichés.'));
  return still(pre);
}

async function pdf(source: Source): Promise<View> {
  if (source.size > PDF_LIMIT) throw new NoPreview('PDF trop volumineux pour être affiché.');
  const pdfjs = await import('pdfjs-dist');
  const { default: workerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  const base = new URL('pdfjs/', document.baseURI).href;
  const task = pdfjs.getDocument({
    data: await readAll(source),
    wasmUrl: `${base}wasm/`,
    standardFontDataUrl: `${base}standard_fonts/`,
  });
  task.onPassword = (submit: (password: string | Error) => void, reason: number) => {
    form({
      title: 'PDF protégé',
      intro: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD ? 'Mot de passe incorrect.' : undefined,
      fields: [{ name: 'password', label: 'Mot de passe du PDF', kind: 'password' }],
      action: 'Ouvrir',
      submit: ({ password }) => password!,
    }).then(submit, submit);
  };
  const doc = await task.promise.catch((error: Error) => {
    void task.destroy();
    throw new NoPreview(error.name === 'PasswordException' ? 'Mot de passe du PDF nécessaire.' : 'PDF illisible.');
  });

  const pages = h('div', { className: 'pages', tabIndex: 0 });
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  const numbers = new Map<Element, number>();
  // Only the pages near the visible area hold an image: phones have little memory for them.
  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) void draw(e.target as HTMLElement);
        else e.target.replaceChildren();
      }
    },
    { root: pages, rootMargin: '100% 0px' },
  );
  const draw = async (box: HTMLElement) => {
    const page = await doc.getPage(numbers.get(box)!);
    const { width, height } = page.getViewport({ scale: 1 });
    box.style.aspectRatio = `${width} / ${height}`;
    const canvas = h('canvas', { role: 'img', aria: { label: `Page ${numbers.get(box)}` } });
    const scale = (box.clientWidth / width) * Math.min(devicePixelRatio, 2);
    const viewport = page.getViewport({ scale: Math.min(scale, 4000 / Math.max(width, height)) });
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    box.replaceChildren(canvas);
    await page.render({ canvas, viewport }).promise;
  };
  for (let i = 1; i <= doc.numPages; i++) {
    const box = h('div', { className: 'page' });
    box.style.aspectRatio = `${first.width} / ${first.height}`;
    numbers.set(box, i);
    pages.append(box);
    observer.observe(box);
  }
  return still(pages, () => {
    observer.disconnect();
    void task.destroy();
    pages.remove();
  });
}
