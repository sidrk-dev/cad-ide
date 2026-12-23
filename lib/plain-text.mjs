// Text that a person reads before deciding must look like what it is. Characters that turn the reading
// direction, or that cannot be seen, can make one sentence look like another.

// Controls, soft hyphen, zero-width marks, direction marks and tag characters. Not tab or line ends.
const UNSEEN = '\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u00AD\\u034F\\u061C\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u206F\\u3164\\uFEFF\\uFFA0\\uFFF0-\\uFFFB\\u{1D173}-\\u{1D17A}\\u{E0000}-\\u{E0FFF}';
const UNSEEN_RE = new RegExp(`[${UNSEEN}]`, 'gu');

/** One line without unseen characters, in Unicode form C. */
export const plainText = (value) => String(value).replace(UNSEEN_RE, '').replace(/\s+/g, ' ').trim().normalize('NFC');

/** The first unseen character of a text as "U+202E", or null. */
export function unseenIn(value) {
  const found = String(value).match(UNSEEN_RE)?.[0];
  return found ? `U+${found.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}` : null;
}

/** Unicode form C, so that an accented name is one name however it was typed. */
export const sameForm = (name) => String(name).normalize('NFC');

/** Key under which names count as the same when only case or a look-alike form differs. */
export const looseKey = (name) => String(name).normalize('NFKC').toLowerCase().replace(UNSEEN_RE, '').trim();
