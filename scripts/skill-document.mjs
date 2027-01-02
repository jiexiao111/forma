import {documentFolderName} from '../service/task-directories.mjs'

// Lexical rule only. Callers must also verify the path on disk.
export function isSkillDocument(name) {
  const skill=/^skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/.exec(name)
  return !!skill && skill[1].length<=64 && documentFolderName(skill[1])
}
