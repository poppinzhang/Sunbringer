import ExpoModulesCore
import Foundation
private import Tailnet

private let networkQueue = DispatchQueue.global(qos: .userInitiated)

public final class SunbringerTailnetModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SunbringerTailnet")

    AsyncFunction("start") { (controlURL: String) in
      let directory = try stateDirectory()
      _ = try checkingError { TailnetStart(directory.path, controlURL, $0) }
    }.runOnQueue(networkQueue)

    AsyncFunction("status") {
      try JSONDecoder().decode([String: String].self, from: Data(try stringResult(TailnetStatus).utf8))
    }.runOnQueue(networkQueue)

    AsyncFunction("stop") { _ = try checkingError(TailnetStop) }.runOnQueue(networkQueue)

    Function("presentationTicket") { (origin: String, scope: String, ticket: String) in
      TailnetPresentationTicket(origin, scope, ticket)
    }

    Function("listenerActive") { (origin: String) in TailnetListenerActive(origin) }

    AsyncFunction("resume") { (longBackground: Bool) in
      TailnetResume(longBackground)
    }.runOnQueue(networkQueue)

    AsyncFunction("discover") {
      try JSONDecoder().decode([[String: String]].self, from: Data(try stringResult(TailnetDiscover).utf8))
    }.runOnQueue(networkQueue)

    AsyncFunction("openRoute") { (routeId: String) in
      try stringResult { TailnetOpenRoute(routeId, $0) }
    }.runOnQueue(networkQueue)
  }
}

private func stateDirectory() throws -> URL {
  let files = FileManager.default
  var directory = try files.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    .appendingPathComponent("tailnet", isDirectory: true)
  try files.createDirectory(at: directory, withIntermediateDirectories: true)
  var values = URLResourceValues()
  values.isExcludedFromBackup = true
  try directory.setResourceValues(values)
  return directory
}

private func checkingError<T>(_ call: (NSErrorPointer) -> T) throws -> T {
  var error: NSError?
  let result = call(&error)
  if let error { throw error }
  return result
}

private func stringResult(_ call: (NSErrorPointer) -> String?) throws -> String {
  guard let value = try checkingError(call) else { throw CocoaError(.coderValueNotFound) }
  return value
}
