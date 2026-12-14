// Compute diff between old snapshot and new snapshot
export function diffSnapshots(oldSnap, newSnap) {
  const added = [];
  const modified = [];
  const removed = [];
  const metaChanged = [];

  for (const [id, part] of newSnap.partsById) {
    const prev = oldSnap?.partsById.get(id);
    if (!prev) {
      added.push(part);
    } else if (prev.hash !== part.hash) {
      modified.push(part);
    } else if (
      prev.gitStatus !== part.gitStatus ||
      prev.group !== part.group ||
      prev.groupIndex !== part.groupIndex ||
      prev.printable !== part.printable ||
      prev.color !== part.color ||
      prev.source !== part.source
    ) {
      metaChanged.push(part);
    }
  }
  if (oldSnap) {
    for (const [id, prev] of oldSnap.partsById) {
      if (!newSnap.partsById.has(id)) {
        removed.push({ id, name: prev.name, group: prev.group });
      }
    }
  }
  return { added, modified, removed, metaChanged };
}

// On reconnect the server may have restarted. Revision numbers alone
// cannot identify an old scene. Compare the meshes we actually displayed.
export function catchUp(parts, snapshot) {
  const partsById = new Map();
  for (const [id, rec] of parts) partsById.set(id, rec.meta);
  const current = new Map(snapshot.parts.map(p => [p.id, p]));
  return diffSnapshots({ partsById }, { partsById: current });
}
