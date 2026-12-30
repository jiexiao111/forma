import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// A move in the desktop sidebar can leave both thread.projectId and cwd
// unchanged. Read only the desktop labels for the requested local chats.
// Never use this optional, version-dependent source to authorize a binding.
export async function desktopProjects(ids, home = process.env.CODEX_HOME || join(homedir(),'.codex')) {
  const labels = new Map()
  if (!ids.length || !ids.every(id => typeof id === 'string' && /^[\da-f-]{36}$/i.test(id))) return labels
  const query = `
    WITH local AS (SELECT key, value FROM settings WHERE scope='global' AND key IN
      ('thread-project-assignments','thread-project-membership-host-ids','projectless-thread-ids','local-projects')),
    chats AS (
      SELECT value AS id FROM json_each('${JSON.stringify(ids)}')
    ), assignment AS (
      SELECT id,
        json_extract((SELECT value FROM local WHERE key='thread-project-assignments'), '$."'||id||'"') AS info,
        json_extract((SELECT value FROM local WHERE key='thread-project-membership-host-ids'), '$."'||id||'"') AS host,
        id IN (SELECT value FROM json_each((SELECT value FROM local WHERE key='projectless-thread-ids'))) AS removed
      FROM chats
    )
    SELECT assignment.id, removed, p.value ->> 'name' AS name, p.value ->> '$.rootPaths[0]' AS root
    FROM assignment LEFT JOIN json_each((SELECT value FROM local WHERE key='local-projects')) p
      ON info ->> 'projectKind' = 'local' AND p.key = info ->> 'projectId'
    WHERE (host IS NULL OR host='local') AND (removed OR p.key IS NOT NULL)
  `
  try {
    const db = join(home,'.codex-global-state.sqlite')
    const {stdout} = await run('/usr/bin/sqlite3',['-readonly','-init','/dev/null','-json',db,query],{timeout:1500})
    for (const {id,removed,name,root} of JSON.parse(stdout || '[]')) {
      if (removed) labels.set(id,null)
      else if (typeof name === 'string' && name.trim()) labels.set(id,name.trim())
      else if (typeof root === 'string' && basename(root)) labels.set(id,basename(root))
    }
  } catch { /* Missing, busy or newer desktop store. Use app-server metadata. */ }
  return labels
}
