// Only accept products of literal integers. A changed representation needs review.
function bytes(source,key) {
  const expression=source.match(new RegExp('^\\s*(?:export\\s+)?const\\s+'+key+'\\s*=\\s*([\\d_* \\t]+);?[ \\t]*(?://.*)?$','m'))?.[1]
  if (!expression) return
  const factors=expression.split('*').map(s=>Number(s.trim().replaceAll('_','')))
  if (factors.every(n=>Number.isSafeInteger(n) && n>0)) return factors.reduce((a,b)=>a*b)
}

// Parse declarations in the selected snapshot; never import the inspected service.
export function limits(read) {
  const library=read('service/library.mjs'),assets=read('service/materials.mjs')
  return {
    MAX_BYTES:bytes(library,'MAX_BYTES'),uploadLimit:bytes(assets,'uploadLimit'),
    imageLimit:bytes(assets,'imageLimit'),textLimit:bytes(assets,'textLimit'),
  }
}

export function projectFacts(files) {
  const read=path=>files.get(path)??''
  const plist=read('mac/Info.plist'),assets=read('service/materials.mjs')
  const value=key=>plist.match(new RegExp('<key>'+key+'</key>\\s*<string>([^<]+)</string>'))?.[1]
  const release={version:value('CFBundleShortVersionString'),build:value('CFBundleVersion'),minimumMacOS:value('LSMinimumSystemVersion')}
  const types=pattern=>[...(assets.match(pattern)?.[1]??'').matchAll(/['"](\.\w+)['"]/g)].map(m=>m[1])
  const preview={images:types(/const\s+imageTypes\s*=\s*\{([^}]+)\}/),text:types(/const\s+textTypes\s*=\s*new Set\(\[([^\]]+)\]/)}
  const sizes=limits(read)
  const missing=Object.entries({...release,...sizes,...preview}).filter(([,v])=>!v || (Array.isArray(v) && !v.length))
  if (missing.length) throw Error('无法提取项目数据，请核对源码声明和读取规则 → '+missing.map(([k])=>k).join('、'))
  const tests=[...files.keys()].filter(p=>/^tests\/[^/]+\.test\.mjs$/.test(p)).sort()
  return {release,limitsBytes:sizes,preview,tests}
}

export function formatFacts({release,limitsBytes,preview,tests}) {
  const size=n=>n%1048576?n/1024+' KB':n/1048576+' MB'
  return [
    '源码版本 '+release.version+'（构建 '+release.build+'），最低 macOS '+release.minimumMacOS,
    '文档上限 '+size(limitsBytes.MAX_BYTES)+'，单个素材上传上限 '+size(limitsBytes.uploadLimit),
    '素材库图片预览 '+size(limitsBytes.imageLimit)+'  '+preview.images.join(' '),
    '素材库文本预览 '+size(limitsBytes.textLimit)+'  '+preview.text.join(' '),
    '服务与工程回归入口（'+tests.length+' 个文件，未执行）',...tests,
  ].join('\n')
}
