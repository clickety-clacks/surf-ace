import UIKit

@main
final class App: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private let display = DisplayController()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = display
        window.makeKeyAndVisible()
        self.window = window
        return true
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        display.setActive(true)
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        display.setActive(false)
    }
}
