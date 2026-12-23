// Put a finished temporary file in the place of another one.
//
// On Windows a file cannot be replaced while any program has it open: the server itself, Git, a virus
// scanner, an editor. That lasts for milliseconds, so it is tried again for about two seconds.
import { rename, rm } from 'node:fs/promises';

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WAITS_MS = [2, 5, 10, 20, 40, 80, 150, 300, 500, 900];

/** Run work again while the file is in use by somebody else. */
export async function whileBusy(work) {
  for (const wait of WAITS_MS) {
    try {
      return await work();
    } catch (err) {
      if (!BUSY.has(err?.code)) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return work();
}

/** Rename `tmp` to `target`. When that stays impossible, `tmp` is removed and `target` is as it was. */
export async function replaceFile(tmp, target) {
  try {
    await whileBusy(() => rename(tmp, target));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
