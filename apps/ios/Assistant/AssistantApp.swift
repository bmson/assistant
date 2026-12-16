import BackgroundTasks
import OSLog
import SwiftUI
import UIKit

final class AssistantAppDelegate: NSObject, UIApplicationDelegate {
    private static let logger = Logger(subsystem: "com.baldvinsmarason.assistant", category: "CalendarRefresh")
    static let calendarRefresh = PhoneCalendarBackgroundRefresh(
        hasPendingRequest: {
            await withCheckedContinuation { continuation in
                BGTaskScheduler.shared.getPendingTaskRequests { requests in
                    continuation.resume(returning: requests.contains {
                        $0.identifier == PhoneCalendarBackgroundRefresh.identifier
                    })
                }
            }
        },
        submit: { date in
            let request = BGAppRefreshTaskRequest(identifier: PhoneCalendarBackgroundRefresh.identifier)
            request.earliestBeginDate = date
            do { try BGTaskScheduler.shared.submit(request) }
            catch { logger.debug("Calendar refresh scheduling unavailable: \(error.localizedDescription, privacy: .public)") }
        },
        cancelPendingRequest: {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: PhoneCalendarBackgroundRefresh.identifier)
        }
    )

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
#if !ASSISTANT_UI_TEST_FIXTURES
        let environment = ProcessInfo.processInfo.environment
        if environment["XCTestConfigurationFilePath"] == nil,
           environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1", environment["ASSISTANT_VISUAL_REVIEW"] != "1" {
            if UserDefaults.standard.bool(forKey: "assistant.connection-configured") {
                PhoneHealthSettings.live.resumeBackgroundSleep()
            } else {
                PhoneHealthSettings.live.bindOwner(server: "", ownerID: nil)
            }
        }
#endif
        Self.calendarRefresh.register { identifier in
            BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { task in
                MainActor.assumeIsolated {
                    Self.calendarRefresh.handle(
                        setExpirationHandler: { task.expirationHandler = $0 },
                        complete: {
                            task.expirationHandler = nil
                            task.setTaskCompleted(success: $0)
                        }
                    )
                }
            }
        }
        return true
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        Task { @MainActor in
            NotificationManager.shared.handleDeviceToken(deviceToken)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Simulator without a sandbox account, or a missing entitlement —
        // push is best-effort; local notifications keep working regardless.
    }
}

@main
struct AssistantApp: App {
    @UIApplicationDelegateAdaptor(AssistantAppDelegate.self) private var appDelegate
    @State private var model: AppModel
    // The approved Figma screen instances explicitly select Light mode.
    // Keep an owner's saved appearance choice; new installs open in that source mode.
    @AppStorage(AssistantAppearance.defaultsKey) private var appearance = AssistantAppearance.light

    init() {
        let model = AppModel(calendarBackgroundRefresh: AssistantAppDelegate.calendarRefresh)
        _model = State(initialValue: model)
        AssistantAppDelegate.calendarRefresh.run = { [weak model] in
            await model?.runPhoneCalendarBackgroundRefresh() ?? false
        }
        // Set the notification delegate and register categories before iOS can
        // deliver a launch response from a tapped notification.
        _ = NotificationManager.shared
        // A background launch for a significant location change must find the
        // location manager listening: constructing it here (not lazily on a
        // foreground access) is what resumes monitoring after a relaunch.
        _ = LocationManager.shared
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(appearance.colorScheme)
#if DEBUG
                .modifier(AssistantNativePreviewConfiguration(serverURL: model.serverURL))
#endif
        }
    }
}
