import ExpoModulesCore

public class BbHolepunchP2pModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BbHolepunchP2p")
    Events("onTunnelEvent")
    Constant("handlesBackgroundSuspendNatively") {
      return false
    }

    Function("isAvailable") { () -> Bool in
      return false
    }

    Function("warmup") {}
    Function("startTunnel") { (_: Int, _: String, _: String?, _: Int, _: String?) in }
    Function("stopTunnel") { (_: Int) in }
    Function("suspend") {}
    Function("resume") {}
    Function("networkChanged") {}
    Function("setRelayThrough") { (_: String?) in }
    Function("setBackgroundSuspendGraceMs") { (_: Double) in }
  }
}
