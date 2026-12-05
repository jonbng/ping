import CoreLocation

@MainActor final class HomeLocation: NSObject, @preconcurrency CLLocationManagerDelegate {
    private let manager = CLLocationManager()
    private var permissionWaiter: CheckedContinuation<Bool, Never>?
    private var fixWaiter: CheckedContinuation<CLLocation?, Never>?
    private var timeout: Task<Void, Never>?
    private var last: CLLocation?
    override init() { super.init(); manager.delegate = self; manager.desiredAccuracy = kCLLocationAccuracyHundredMeters }
    var hasHome: Bool { UserDefaults.standard.array(forKey: "walkie.home") != nil }
    var atHome: Bool {
        guard let coords = UserDefaults.standard.array(forKey: "walkie.home") as? [Double], coords.count == 2,
              let last, abs(last.timestamp.timeIntervalSinceNow) < 300, last.horizontalAccuracy >= 0, last.horizontalAccuracy < 200 else { return false }
        return last.distance(from: CLLocation(latitude: coords[0], longitude: coords[1])) < 200
    }
    func permission() async -> Bool {
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse: return true
        case .notDetermined:
            guard permissionWaiter == nil else { return false }
            return await withCheckedContinuation { permissionWaiter = $0; manager.requestWhenInUseAuthorization() }
        default: return false
        }
    }
    func refresh() {
        if [.authorizedAlways, .authorizedWhenInUse].contains(manager.authorizationStatus) { manager.requestLocation() }
    }
    func markHome() async -> Bool {
        guard await permission(), fixWaiter == nil else { return false }
        let fix: CLLocation? = await withCheckedContinuation { continuation in
            fixWaiter = continuation; manager.requestLocation()
            timeout = Task {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard !Task.isCancelled else { return }
                fixWaiter?.resume(returning: nil); fixWaiter = nil
            }
        }
        guard let fix, fix.horizontalAccuracy >= 0, fix.horizontalAccuracy < 200 else { return false }
        UserDefaults.standard.set([fix.coordinate.latitude, fix.coordinate.longitude], forKey: "walkie.home")
        return true
    }
    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard manager.authorizationStatus != .notDetermined else { return }
        permissionWaiter?.resume(returning: [.authorizedAlways, .authorizedWhenInUse].contains(manager.authorizationStatus))
        permissionWaiter = nil
    }
    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        last = locations.last; timeout?.cancel()
        fixWaiter?.resume(returning: last); fixWaiter = nil
    }
    func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        timeout?.cancel(); fixWaiter?.resume(returning: nil); fixWaiter = nil
    }
}
