import Foundation

// Recheck identity after the helper has launched. FileManager uses the
// volume's Trash and reports failure if recycling is unavailable.
let args = CommandLine.arguments
guard args.count == 5, args[1].hasPrefix("/") else { exit(1) }
let url = URL(fileURLWithPath: args[1])
guard let resolved = realpath(args[1], nil) else { exit(2) }
defer { free(resolved) }
var info = stat()
guard String(cString: resolved) == args[1], lstat(args[1], &info) == 0,
      String(info.st_dev) == args[2], String(info.st_ino) == args[3],
      args[4] == "folder" ? (info.st_mode & S_IFMT) == S_IFDIR :
        (info.st_mode & S_IFMT) == S_IFREG && info.st_nlink == 1 else { exit(2) }
do {
    try FileManager.default.trashItem(at: url, resultingItemURL: nil)
} catch { exit(3) }
