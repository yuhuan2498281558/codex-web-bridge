import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, normalize, relative, sep } from 'node:path';

export const directory = (value) => {
  if (typeof value !== 'string' || !isAbsolute(value)) return null;
  try {
    const path = realpathSync(value);
    return statSync(path).isDirectory() ? path : null;
  } catch { return null; }
};
export function contains(base, child) {
  const rest = relative(base, child);
  return rest === '' || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep));
}
const home = directory(homedir()) || homedir();
const labels = new Set(['Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures',
  'Public', 'Applications', 'Developer', 'Projects', 'repos', 'Workspace', 'Workspaces']);
const lower = value => value.toLocaleLowerCase('en-US');
const broad = new Set([...labels].map(lower));

export function writableDirectory(cwd) {
  if (!cwd) return false;
  if (contains(home, cwd)) {
    const parts = relative(home, cwd).split(sep);
    if (!parts[0]) return false;
    // Permit project folders in Codex worktrees, but never the Codex data directory itself.
    if (lower(parts[0]) === '.codex' && lower(parts[1] || '') === 'worktrees') {
      return parts.length >= 4 && !parts.slice(2).some(part => part.startsWith('.'));
    }
    if (parts.some(part => part.startsWith('.')) || lower(parts[0]) === 'library') return false;
    return parts.length > 1 || !broad.has(lower(parts[0]));
  }
  if (contains('/Volumes', cwd)) return relative('/Volumes', cwd).split(sep).filter(Boolean).length >= 2;
  return cwd !== '/Users/Shared' && contains('/Users/Shared', cwd) &&
    !relative('/Users/Shared', cwd).split(sep).some(part => part.startsWith('.'));
}

export const stableKey = value => createHash('sha256').update(value).digest('hex').slice(0, 32);
export const shortPath = (path) => contains(home, path) ? '~' + (path === home ? '' : sep + relative(home, path)) : path;

export function makeCatalog(projects, active, archived, fallback, writable) {
  const folders = new Map();
  const getFolder = (path) => {
    const input = normalize(path);
    if (!folders.has(input)) {
      const real = directory(input);
      folders.set(input, { id: stableKey(real || input), path: input, real, label: shortPath(real || input),
        write: writable && writableDirectory(real) });
    }
    return folders.get(input);
  };

  const groups = new Map();
  const registered = projects.filter(p => typeof p.id === 'string').map((p) => {
    const roots = [...new Map(p.roots.filter(root => typeof root.path === 'string' && isAbsolute(root.path))
      .map(root => getFolder(root.path)).map(root => [root.id, root])).values()];
    const group = { id: 'p-' + stableKey(p.id), projectId: p.id, kind: 'project',
      name: p.name || '未命名项目', roots, active: 0, archived: 0 };
    groups.set(group.id, group);
    return group;
  });
  const registeredIds = new Map(registered.map(p => [p.projectId, p]));
  const registeredRoots = registered.flatMap(group => group.roots.map(folder => ({ group, folder })))
    .sort((a, b) => (b.folder.real || b.folder.path).length - (a.folder.real || a.folder.path).length);

  function linked(path) {
    const folder = getFolder(path);
    return registeredRoots.find(({ folder: root }) => root.id === folder.id ||
      root.real && writableDirectory(root.real) && contains(root.real, folder.real || folder.path))?.group;
  }
  function extra(folder) {
    const id = 'w-' + folder.id;
    if (!groups.has(id)) groups.set(id, { id, kind: 'folder', name: basename(folder.path) || '未归项目',
      roots: [folder], active: 0, archived: 0 });
    return groups.get(id);
  }
  function groupFor(thread) {
    if (thread.projectId && registeredIds.has(thread.projectId)) return registeredIds.get(thread.projectId);
    if (typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd)) return null;
    return linked(thread.cwd) || extra(getFolder(thread.cwd));
  }
  for (const [rows, key] of [[active, 'active'], [archived, 'archived']]) {
    for (const thread of rows) {
      const group = groupFor(thread);
      if (group) group[key]++;
    }
  }
  const fallbackFolder = getFolder(fallback);
  const defaultGroup = linked(fallback) || extra(fallbackFolder);
  const defaultFolder = defaultGroup.roots.find(folder => folder.real === fallbackFolder.real)
    || defaultGroup.roots.find(folder => folder.real && contains(folder.real, fallback)) || fallbackFolder;
  return { groups, groupFor, getFolder, defaultGroup, defaultFolder, active, archived };
}

export function publicCatalog(catalog) {
  const group = ({ id, kind, name, roots, active, archived }) => ({
    id, kind, name, active, archived,
    roots: roots.map(({ id, label, real, write }) => ({ id, label, ready: Boolean(real), write })),
  });
  return {
    projects: [...catalog.groups.values()].map(group),
    active: catalog.active.length, archived: catalog.archived.length,
    defaultProject: catalog.defaultGroup.id, defaultRoot: catalog.defaultFolder.id,
  };
}
