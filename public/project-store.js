// Keys for what the browser keeps. Projects that are opened one after the other share an address, and
// many have a model called "mesh", so every key carries the project. Its id comes from the server and is
// a hash, not the path. Keys of earlier versions had no project and are not read: nobody can tell whose
// they are.
let project = null;
const isId = (id) => typeof id === 'string' && /^[0-9a-f]{8,64}$/.test(id);

export function setProject(id) {
  if (isId(id)) project = id;
}

/** Whether an answer of the server is about another project than the one this page was loaded for. */
export const isOtherProject = (id) => project !== null && isId(id) && id !== project;

let onRefused = () => {};
/** `fn` gets the project that the server is about when it refuses to write for this page. */
export function onOtherProject(fn) { onRefused = fn; }

/** fetch for everything that is no plain read: it says which project this page is about. */
export async function projectFetch(url, options = {}) {
  const resp = await fetch(url, project ? { ...options, headers: { ...options.headers, 'X-Cad-Ide-Project': project } } : options);
  if (resp.status === 409) {
    const data = await resp.clone().json().catch(() => null);
    if (data?.code === 'OTHER_PROJECT') onRefused(data.project);
  }
  return resp;
}

/** The key for one thing of this project, or null while the project is not known: then nothing is kept. */
export const projectKey = (prefix, name) => (project ? `${prefix}${project}.${name}` : null);
