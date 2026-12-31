const graphemes = new Intl.Segmenter(undefined, {granularity:'grapheme'})
const characters = text => Array.from(graphemes.segment(text), part => part.segment)
const characterLimit = 16384

// Keep line endings, including CRLF, without requiring regexp lookbehind
// from the host WebKit. Stop before allocating a token per line of huge files.
function linesOf(text) {
  const lines=[]
  let from=0
  while (from<text.length && lines.length<8192) {
    const newline=text.indexOf('\n',from)
    const to=newline<0 ? text.length : newline+1
    lines.push(text.slice(from,to))
    from=to
  }
  return lines
}

// A display diff only. The two sides must still reconstruct the exact source
// strings, including line endings, Markdown syntax and invisible characters.
export function diffParts(before, after) {
  const parts = []
  function add(type, text) {
    if (!text) return
    const last = parts.at(-1)
    if (last?.type === type) last.text += text
    else parts.push({type,text})
  }
  function replace(a,b) {
    add('delete',a)
    add('insert',b)
  }

  // Split at the longest shared run. Bound total comparisons, recursion and
  // rendered fragments even when a repeated token has many possible matches.
  let budget = 250000, remaining = 65536
  function compare(a,b,lines) {
    const positions = new Map()
    for (let j=0; j<b.length; j++) {
      if (!positions.has(b[j])) positions.set(b[j],[])
      positions.get(b[j]).push(j)
    }
    function split(i,j,endA,endB,depth) {
      const start = i
      while (i<endA && j<endB && a[i]===b[j]) { i++; j++ }
      add('equal',a.slice(start,i).join(''))
      const end = endA
      while (i<endA && j<endB && a[endA-1]===b[endB-1]) { endA--; endB-- }
      // Isolated characters in two rewritten passages tend to be noise.
      const minimum = lines || Math.max(endA-i,endB-j)<=5 ? 1 : 2
      let x,y,best = 0
      if (i<endA && j<endB && depth<24 && parts.length<600 && budget>0) {
        search: for (let p=i; p<endA-best; p++) {
          for (const q of positions.get(a[p]) || []) {
            if (--budget<0) break search
            if (q>=endB-best) break
            if (q<j || (p>i && q>j && a[p-1]===b[q-1])) continue
            let size=1
            while (p+size<endA && q+size<endB && a[p+size]===b[q+size] && --budget>0) size++
            if (size>best) { x=p; y=q; best=size }
          }
        }
      }
      if (best>=minimum) {
        split(i,j,x,y,depth+1)
        add('equal',a.slice(x,x+best).join(''))
        split(x+best,y+best,endA,endB,depth+1)
      } else {
        const left=a.slice(i,endA).join(''), right=b.slice(j,endB).join('')
        if (lines && remaining>0 && parts.length<600) refine(left,right)
        else replace(left,right)
      }
      add('equal',a.slice(endA,end).join(''))
    }
    split(0,0,a.length,b.length,0)
  }

  function refine(a,b) {
    if (!a || !b) return replace(a,b)
    if (a.length+b.length <= characterLimit) {
      remaining -= a.length+b.length
      return compare(characters(a),characters(b),false)
    }
    // A single long line can be several megabytes. Only segment the edges
    // where the common prefix/suffix would cut through a grapheme.
    let start=0, tail=0
    const limit=Math.min(a.length,b.length)
    while (start<limit && a[start]===b[start]) start++
    while (tail<limit-start && a[a.length-1-tail]===b[b.length-1-tail]) tail++
    for (const text of [a,b]) {
      const segments=graphemes.segment(text)
      if (start && start<text.length) start=segments.containing(start).index
      if (tail && tail<text.length) {
        const prev=segments.containing(text.length-tail-1)
        tail=text.length-prev.index-prev.segment.length
      }
    }
    add('equal',a.slice(0,start))
    const left=a.slice(start,a.length-tail), right=b.slice(start,b.length-tail)
    if (left.length+right.length<=characterLimit) refine(left,right)
    else replace(left,right)
    if (tail) add('equal',a.slice(-tail))
  }

  if (before===after) add('equal',before)
  else if (before && after && before.length+after.length>characterLimit) {
    const a=linesOf(before), b=linesOf(after)
    if (a.length<8192 && b.length<8192) compare(a,b,true)
    else refine(before,after)
  } else refine(before,after)
  return parts
}
