// One-time, explicit local setup. Never run this from the build or updater.
import Foundation
import Security
import CryptoKit

func stop(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func check(_ status: OSStatus) {
    guard status == errSecSuccess else {
        stop("钥匙串操作失败。\(SecCopyErrorMessageString(status, nil) as String? ?? String(status))")
    }
}

let name = "Forma Local Code Signing"
let files = FileManager.default
let dir = files.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Forma")
let pin = dir.appendingPathComponent("signing-identity")
guard !files.fileExists(atPath: pin.path) else { stop("已配置本机签名，未创建新证书。") }
try files.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

var keychain: SecKeychain?
check(SecKeychainCopyDefault(&keychain))
guard let keychain else { stop("未找到默认钥匙串。") }
let query = [kSecClass: kSecClassCertificate, kSecAttrLabel: name,
             kSecMatchSearchList: [keychain]] as CFDictionary
let existing = SecItemCopyMatching(query, nil)
guard existing == errSecItemNotFound else {
    if existing == errSecSuccess { stop("钥匙串已有同名证书，请先核对原证书指纹。") }
    check(existing)
    exit(1)
}

// Permit just the system signing tool. Never install a trusted root or
// enable access by all programs. Import as a non-exportable signing key.
var tool: SecTrustedApplication?
check(SecTrustedApplicationCreateFromPath("/usr/bin/codesign", &tool))
guard let tool else { stop("找不到系统签名工具。") }
var acl: SecAccess?
check(SecAccessCreate(name as CFString, [tool] as CFArray, &acl))
guard let acl else { stop("无法创建私钥访问控制。") }

// Both halves travel over an anonymous pipe. No private file, passphrase
// argument or private material in the build output, source tree or logs.
let config = """
[req]
prompt = no
distinguished_name = subject
x509_extensions = signing
[subject]
CN = \(name)
[signing]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
subjectKeyIdentifier = hash

"""
let process = Process(), input = Pipe(), output = Pipe()
process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
process.arguments = ["req", "-new", "-x509", "-sha256", "-newkey", "rsa:3072",
                     "-days", "3650", "-nodes", "-keyout", "/dev/stdout", "-config", "/dev/stdin"]
process.standardInput = input
process.standardOutput = output
process.standardError = FileHandle.nullDevice
try process.run()
input.fileHandleForWriting.write(Data(config.utf8))
try input.fileHandleForWriting.close()
var pem = output.fileHandleForReading.readDataToEndOfFile()
process.waitUntilExit()
guard process.terminationStatus == 0 else { stop("生成本机代码签名证书失败。") }

var format = SecExternalFormat.formatPEMSequence
var params = SecItemImportExportKeyParameters()
params.accessRef = Unmanaged.passUnretained(acl)
let usage = [kSecAttrCanSign] as CFArray
let attrs = [kSecAttrIsPermanent, kSecAttrIsSensitive] as CFArray
params.keyUsage = Unmanaged.passUnretained(usage)
params.keyAttributes = Unmanaged.passUnretained(attrs)
var items: CFArray?
let status = withExtendedLifetime((acl, usage, attrs)) {
    let oneKey = SecItemImportExportFlags(rawValue: 1) // kSecKeyImportOnlyOne
    return SecItemImport(pem as CFData, nil, &format, nil, oneKey, &params, keychain, &items)
}
pem.resetBytes(in: 0..<pem.count)
check(status)
let imported = items as? [AnyObject] ?? []
var leaf: SecCertificate?
for item in imported {
    if CFGetTypeID(item) == SecCertificateGetTypeID() {
        leaf = (item as! SecCertificate)
    } else if CFGetTypeID(item) == SecIdentityGetTypeID() {
        check(SecIdentityCopyCertificate(item as! SecIdentity, &leaf))
    }
}
guard let certificate = leaf else { stop("未取得已导入的证书，请在钥匙串中核对。") }
var identity: SecIdentity?
check(SecIdentityCreateWithCertificate(keychain, certificate, &identity))
var key: SecKey?
check(SecIdentityCopyPrivateKey(identity!, &key))
guard let properties = SecKeyCopyAttributes(key!) as? [String: Any],
      properties[kSecAttrIsExtractable as String] as? Bool == false else {
    stop("未确认私钥不可导出，未启用本机签名。")
}
// codesign accepts the certificate's 40-hex selector. This is public data.
let der = SecCertificateCopyData(certificate) as Data
let selector = Insecure.SHA1.hash(data: der).map { String(format: "%02X", $0) }.joined()
try Data((selector + "\n").utf8).write(to: pin, options: .withoutOverwriting)
print("已在本机钥匙串创建 Forma 代码签名身份。")
