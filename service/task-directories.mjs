import path from 'node:path'

// Lexical check for stored task membership. Filesystem access also requires
// a canonical directory and a regular file, checked immediately before use.
export function documentFolderName(name) {
  return !!name && !name.startsWith('.') && !/[\\/:\x00-\x1f\x7f]/.test(name) &&
    !/(^|\.)assets$/i.test(name) && name.toLowerCase()!=='node_modules' && name.isWellFormed()
}

export function containsDirectory(root,dir) {
  if (!root || !dir || !path.isAbsolute(root) || !path.isAbsolute(dir)) return false
  return dir===root || dir.startsWith(root+path.sep) &&
    dir.slice(root.length+1).split(path.sep).every(documentFolderName)
}
