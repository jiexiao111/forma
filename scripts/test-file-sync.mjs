import {fstatSync} from 'node:fs'

// Only packaged in Forma Test. Node's permission mode disallows fchmod and
// fsync. Keep the atomic rename but accept only private, disposable files.
export function finishWrite(fd,mode) {
  if ((mode & 0o777)!==0o600 || (fstatSync(fd).mode & 0o777)!==0o600) {
    throw new Error('测试版只写入私有临时文件。')
  }
}
