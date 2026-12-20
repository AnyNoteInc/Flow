// flow-keychain: the secret provider of the flow-local service (S6-03).
//
// Items are generic passwords of the service "flow-local", one per secret name. The value of
// `set` comes on stdin, never in arguments, which other processes can read. Items are created
// by this binary, so the keychain trusts only it to read them without asking the user.
//
//   flow-keychain [--keychain <path>] set <name>      value on stdin
//   flow-keychain [--keychain <path>] get <name>      value on stdout; exit 44 if missing
//   flow-keychain [--keychain <path>] delete <name>
//   flow-keychain [--keychain <path>] list            names, one per line
//   flow-keychain [--keychain <path>] clear           deletes every item of the service
//
// --keychain is for tests: a temporary keychain file instead of the user's login keychain.
import Foundation
import Security

let service = "flow-local"
let missing: Int32 = 44

func fail(_ message: String, _ code: Int32 = 1) -> Never {
  FileHandle.standardError.write(("flow-keychain: " + message + "\n").data(using: .utf8)!)
  exit(code)
}

func validName(_ name: String) -> Bool {
  // Same shape as secretName in @flow/shared.
  name.range(of: #"^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,127}$"#, options: .regularExpression) != nil
}

var args = Array(CommandLine.arguments.dropFirst())
var keychain: SecKeychain?
if args.first == "--keychain" {
  guard args.count >= 2 else { fail("missing keychain path") }
  var opened: SecKeychain?
  let status = SecKeychainOpen(args[1], &opened)
  guard status == errSecSuccess, let found = opened else { fail("cannot open keychain (\(status))") }
  keychain = found
  args.removeFirst(2)
}
guard let command = args.first else { fail("missing command") }

func base(_ name: String?) -> [String: Any] {
  var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
  if let name { query[kSecAttrAccount as String] = name }
  if let keychain { query[kSecMatchSearchList as String] = [keychain] }
  return query
}

func check(_ status: OSStatus, _ what: String) {
  if status != errSecSuccess { fail("\(what) failed (\(status))") }
}

func name(at index: Int) -> String {
  guard args.count == index + 1 else { fail("expected one secret name") }
  let value = args[index]
  guard validName(value) else { fail("invalid secret name") }
  return value
}

switch command {
case "set":
  let account = name(at: 1)
  let value = FileHandle.standardInput.readDataToEndOfFile()
  guard !value.isEmpty, value.count <= 16_384 else { fail("the value must be 1..16384 bytes") }
  let update = SecItemUpdate(base(account) as CFDictionary, [kSecValueData as String: value] as CFDictionary)
  if update == errSecItemNotFound {
    var item = base(account)
    item.removeValue(forKey: kSecMatchSearchList as String)
    if let keychain { item[kSecUseKeychain as String] = keychain }
    item[kSecValueData as String] = value
    item[kSecAttrLabel as String] = "Поток · локальный сервер · " + account
    check(SecItemAdd(item as CFDictionary, nil), "add")
  } else {
    check(update, "update")
  }
case "get":
  var query = base(name(at: 1))
  query[kSecReturnData as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitOne
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  if status == errSecItemNotFound { exit(missing) }
  check(status, "read")
  guard let data = result as? Data else { fail("unexpected item") }
  FileHandle.standardOutput.write(data)
case "delete":
  let status = SecItemDelete(base(name(at: 1)) as CFDictionary)
  if status != errSecItemNotFound { check(status, "delete") }
case "list":
  guard args.count == 1 else { fail("list takes no arguments") }
  var query = base(nil)
  query[kSecReturnAttributes as String] = true
  query[kSecMatchLimit as String] = kSecMatchLimitAll
  var result: CFTypeRef?
  let status = SecItemCopyMatching(query as CFDictionary, &result)
  if status == errSecItemNotFound { exit(0) }
  check(status, "list")
  let names = ((result as? [[String: Any]]) ?? []).compactMap { $0[kSecAttrAccount as String] as? String }.sorted()
  for item in names { print(item) }
case "clear":
  guard args.count == 1 else { fail("clear takes no arguments") }
  // SecItemDelete removes one match at a time for generic passwords on file keychains.
  while true {
    let status = SecItemDelete(base(nil) as CFDictionary)
    if status == errSecItemNotFound { break }
    check(status, "clear")
  }
default:
  fail("unknown command")
}
