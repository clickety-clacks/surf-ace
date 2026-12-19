// The macOS mouse for pane-pointer.mjs: mouse move|down|drag|up|scroll X Y
import CoreGraphics
import Foundation

let arguments = CommandLine.arguments
let point = CGPoint(x: Double(arguments[2])!, y: Double(arguments[3])!)
let types: [String: CGEventType] = ["move": .mouseMoved, "down": .leftMouseDown, "drag": .leftMouseDragged, "up": .leftMouseUp]
let event = types[arguments[1]].map { CGEvent(mouseEventSource: nil, mouseType: $0, mouseCursorPosition: point, mouseButton: .left)! }
    ?? CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: -60, wheel2: 0, wheel3: 0)!
event.post(tap: .cghidEventTap)
usleep(50_000)
