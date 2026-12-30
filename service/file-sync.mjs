import {fchmodSync,fsyncSync} from 'node:fs'

export function finishWrite(fd,mode) {
  fchmodSync(fd,mode & 0o777)
  fsyncSync(fd)
}
