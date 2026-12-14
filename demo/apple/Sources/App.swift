import UIKit

@main
final class App: UIResponder, UIApplicationDelegate {}

final class DemoScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let display = DisplayController()

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = display
        self.window = window
        window.makeKeyAndVisible()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        display.setActive(true)
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        display.setActive(false)
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        display.setActive(false)
    }
}
