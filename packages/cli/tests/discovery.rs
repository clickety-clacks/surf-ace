//! Exercises the real CLI, Bonjour packets, and the fleet WebSocket handshake.
use mdns_sd::{DaemonEvent, ServiceDaemon, ServiceInfo};
use serde_json::{json, Value};
use std::{net::TcpListener, path::Path, process::Command, thread};
use tungstenite::Message;
use uuid::Uuid;

const SERVICE_TYPE: &str = "_surf-ace-fleet._tcp.local.";

fn directory(id: &Value, fleet: &str) -> Value {
    json!({
        "v": 1, "id": id, "type": "directory", "fleetId": fleet, "revision": 1,
        "windows": [{
            "installationId":"one","online":true,"windowId":"w1","windowLabel":"a",
            "windowGeneration":1,"panes":[{"paneId":"p1","paneLabel":1,"paneGeneration":1}],
        }],
    })
}

fn list(state: &Path, hint: Option<&str>, code: i32) -> Value {
    run(&["list"], state, hint, code)
}

fn run(args: &[&str], state: &Path, hint: Option<&str>, code: i32) -> Value {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_surf-ace"));
    cmd.arg("--state-root")
        .arg(state)
        .args(args)
        .env_remove("SURF_ACE_URL");
    if let Some(hint) = hint {
        cmd.env("SURF_ACE_URL", hint);
    }
    let output = cmd.output().unwrap();
    assert_eq!(output.status.code(), Some(code), "{output:?}");
    serde_json::from_slice(&output.stdout).unwrap()
}

fn receive(socket: &mut tungstenite::WebSocket<std::net::TcpStream>) -> Value {
    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap()
}

fn advertise(service: &ServiceDaemon, port: u16) -> String {
    let events = service.monitor().unwrap();
    let name = Uuid::new_v4().to_string();
    let info = ServiceInfo::new(
        SERVICE_TYPE,
        &name,
        &format!("{name}.local."),
        "127.0.0.1",
        port,
        &[("v", "1"), ("path", "/ws"), ("scheme", "ws")][..],
    )
    .unwrap();
    let fullname = info.get_fullname().to_owned();
    service.register(info).unwrap();
    for event in events.iter() {
        if matches!(event, DaemonEvent::Announce(ref announced, _) if announced == &fullname) {
            break;
        }
    }

    fullname
}

#[test]
#[ignore = "requires a disposable network with no other demo Bonjour advertisements"]
fn discovers_and_finishes_without_a_service() {
    let temp = tempfile::tempdir().unwrap();
    let state = temp.path().join("auto");
    assert_eq!(list(&state, None, 1)["code"], "service_unavailable");
    eprintln!("Fresh CLI without an advertisement returned service_unavailable");

    let dead = TcpListener::bind("127.0.0.1:0").unwrap();
    let dead_url = format!("ws://{}/ws", dead.local_addr().unwrap());
    drop(dead);

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let service = ServiceDaemon::new().unwrap();
    let fullname = advertise(&service, port);

    let peer = thread::spawn(move || {
        for stream in listener.incoming().take(2) {
            let mut socket = tungstenite::accept(stream.unwrap()).unwrap();
            let hello = receive(&mut socket);
            assert_eq!(hello["type"], "hello");
            socket
                .send(Message::text(json!({
                    "v": 1, "id": hello["id"], "type": "welcome", "fleetId": "demo", "sessionId": "1",
                }).to_string()))
                .unwrap();
            let list = receive(&mut socket);
            assert_eq!(list["type"], "list");
            socket
                .send(Message::text(directory(&list["id"], "demo").to_string()))
                .unwrap();
        }
    });
    let first = list(&state, None, 0);
    assert_eq!(first["fleetId"], "demo");
    assert_eq!(first["windows"][0]["panes"][0]["paneLabel"], 1);
    eprintln!("Fresh CLI resolved an advertisement and read the directory");
    assert_eq!(
        list(&temp.path().join("hint-fallback"), Some(&dead_url), 0)["fleetId"],
        "demo"
    );
    eprintln!("CLI with an unreachable hint resolved the advertisement");
    peer.join().unwrap();
    service.unregister(&fullname).unwrap().recv().unwrap();
    service.shutdown().unwrap();

    assert_eq!(list(&state, None, 1)["code"], "service_unavailable");
    eprintln!("Remembered URL without a live advertisement returned service_unavailable");
    assert_eq!(
        list(&state, Some(&dead_url), 1)["code"],
        "service_unavailable"
    );
    eprintln!("Unreachable hint and remembered URL returned service_unavailable");

    let competing = TcpListener::bind("127.0.0.1:0").unwrap();
    let service = ServiceDaemon::new().unwrap();
    let fullname = advertise(&service, competing.local_addr().unwrap().port());
    let peer = thread::spawn(move || {
        for (index, stream) in competing.incoming().take(3).enumerate() {
            let mut socket = tungstenite::accept(stream.unwrap()).unwrap();
            let hello = receive(&mut socket);
            assert_eq!(hello["type"], "hello");
            socket
                .send(Message::text(
                    json!({
                        "v": 1, "id": hello["id"], "type": "welcome",
                        "fleetId": "competing", "sessionId": "1",
                    })
                    .to_string(),
                ))
                .unwrap();
            if index < 2 {
                assert!(matches!(socket.read().unwrap(), Message::Close(_)));
            } else {
                let request = receive(&mut socket);
                assert_eq!(request["type"], "list");
                socket
                    .send(Message::text(
                        directory(&request["id"], "competing").to_string(),
                    ))
                    .unwrap();
            }
        }
    });
    assert_eq!(list(&state, None, 1)["code"], "fleet_mismatch");
    assert_eq!(
        run(&["show", "a1", "https://example.com/"], &state, None, 1)["code"],
        "fleet_mismatch",
    );
    let fresh = list(&temp.path().join("explicitly-separate"), None, 0);
    assert_eq!(fresh["fleetId"], "competing");
    assert_eq!(fresh["windows"][0]["panes"][0]["paneLabel"], 1);
    peer.join().unwrap();
    eprintln!("A bound CLI stopped before list or invoke on the independently advertised fleet with the same pane number");
    service.unregister(&fullname).unwrap().recv().unwrap();
    service.shutdown().unwrap();
}
