// Decodes photos on a worker thread. createImageBitmap decodes off the main thread anywhere, but it
// scales the picture down on the thread that asked: about 30 ms for a camera photo on a fast Mac and
// 100 or more on an office laptop, which shows as a hitch while zooming or scrolling through rows.

const SOURCE = `onmessage = async (e) => {
  const { id, blob, opts } = e.data;
  try {
    const bmp = await createImageBitmap(blob, opts);
    postMessage({ id, bmp }, [bmp]);
  } catch (err) {
    postMessage({ id, error: String((err && err.message) || err) });
  }
};`;

let worker: Worker | null | undefined;
let seq = 0;
const waiting = new Map<number, { blob: Blob; opts: ImageBitmapOptions; resolve: (b: ImageBitmap) => void; reject: (e: Error) => void }>();

/** No worker here (or it broke): everything still waiting is decoded on this thread instead. */
function giveUp() {
  worker?.terminate();
  worker = null;
  for (const w of waiting.values()) createImageBitmap(w.blob, w.opts).then(w.resolve, w.reject);
  waiting.clear();
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    const url = URL.createObjectURL(new Blob([SOURCE], { type: 'text/javascript' }));
    worker = new Worker(url);
    worker.onmessage = (e: MessageEvent<{ id: number; bmp?: ImageBitmap; error?: string }>) => {
      const w = waiting.get(e.data.id);
      waiting.delete(e.data.id);
      if (!w) e.data.bmp?.close();
      else if (e.data.bmp) w.resolve(e.data.bmp);
      else w.reject(new Error(e.data.error ?? 'Could not decode the picture'));
    };
    worker.onerror = giveUp;
  } catch {
    worker = null;
  }
  return worker;
}

/** createImageBitmap, off the main thread. */
export function decodeBitmap(blob: Blob, opts: ImageBitmapOptions): Promise<ImageBitmap> {
  const w = getWorker();
  if (!w) return createImageBitmap(blob, opts);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { blob, opts, resolve, reject });
    w.postMessage({ id, blob, opts });
  });
}
