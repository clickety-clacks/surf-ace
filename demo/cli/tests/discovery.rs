//! Exercises the real CLI, Bonjour packets, and the fleet WebSocket handshake.
use mdns_sd::{DaemonEvent, ServiceDaemon, ServiceInfo};
use serde_json::{json, Value};
use std::{net::TcpListener, path::Path, process::Command, thread};
use tungstenite::Message;
use uuid::Uuid;

const SERVICE_TYPE: &str = "_surf-ace-demo._tcp.local.";

fn list(state: &Path, hint: Option<&str>, code: i32) -> Value {
    run(&["list"], state, hint, code)
}

fn run(args: &[&str], state: &Path, hint: Option<&str>, code: i32) -> Value {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_surf-ace"));
    cmd.args(args)
        .env("SURF_ACE_DEMO_STATE", state)
        .env_remove("SURF_ACE_DEMO_URL");
    if let Some(hint) = hint {
        cmd.env("SURF_ACE_DEMO_URL", hint);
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
        &[("path", "/ws")][..],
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
                .send(Message::text(
                    json!({
                        "v": 1, "id": list["id"], "type": "directory",
                        "fleetId": "demo", "revision": 1, "windows": [],
                    })
                    .to_string(),
                ))
                .unwrap();
        }
    });
    assert_eq!(list(&state, None, 0)["fleetId"], "demo");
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
        for stream in competing.incoming().take(2) {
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
            assert!(matches!(socket.read().unwrap(), Message::Close(_)));
        }
    });
    assert_eq!(list(&state, None, 1)["code"], "fleet_mismatch");
    assert_eq!(
        run(&["show", "a1", "https://example.com/"], &state, None, 1)["code"],
        "fleet_mismatch",
    );
    peer.join().unwrap();
    eprintln!("An independent Bonjour fleet received hello only, with no list or invoke");
    service.unregister(&fullname).unwrap().recv().unwrap();
    service.shutdown().unwrap();
}
