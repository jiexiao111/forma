// The editor and service resolve destinations only on parsed Image/Link nodes.
export function inlineTarget(node, slice) {
  const [open, close, paren] = node.getChildren('LinkMark')
  if (!open || !close) return
  const url = node.getChild('URL')
  let to = node.to, target = '', cursor = to - 1
  if (url) {
    target = slice(url.from, url.to)
    cursor = url.to
    if (target.startsWith('<') && target.endsWith('>')) {
      target = target.slice(1, -1)
      cursor--
    }
  } else if (!paren) {
    // Unquoted spaces end a CommonMark destination. Also accept local names
    // pasted from Finder, stopping at the matching ')' on this same line.
    if (slice(to, to + 1) !== '(') return
    const rest = slice(to, to + 4096)
    let depth = 1, i = 1
    for (; i < rest.length && rest[i] !== '\n'; i++) {
      if (rest[i] === '\\' && rest[i + 1] !== '\n') i++
      else if (rest[i] === '(') depth++
      else if (rest[i] === ')' && --depth === 0) break
    }
    if (depth) return
    const value = rest.slice(1, i).replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trimEnd()
    target = value.trimStart()
    cursor = to + 1 + value.length
    to += i + 1
  }
  return {target, to, cursor, alt: slice(open.to, close.from).replace(/\\([\[\]])/g, '$1')}
}

// Both inline Markdown and table cells use the same saved Link offset.
export function fileLink(node, target, read) {
  if (!target && !node.getChild('LinkLabel')) return
  const at = String(node.from)
  return read ? {
    tagName:'a', attributes:{
      href:'#fileViewer', 'data-file-at':at, 'aria-haspopup':'dialog',
      title:target?.target || '预览链接文件',
    },
  } : {
    tagName:'button', attributes:{
      type:'button', 'data-file-at':at, 'data-edit-at':String(target?.cursor ?? node.to - 1),
      title:'单击编辑源码，双击打开文件', 'aria-keyshortcuts':'Enter Space',
    },
  }
}
