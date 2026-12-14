use crate::state::Fleet;
use mdns_sd::{ServiceDaemon, ServiceEvent};
use serde_json::{json, Value};
use std::{collections::HashSet, env, io, net::TcpStream};
use tungstenite::{
    client::IntoClientRequest,
    protocol::{
        frame::{
            coding::{Data, OpCode},
            Frame,
        },
        WebSocketConfig,
    },
    stream::MaybeTlsStream,
    Message, WebSocket,
};
use uuid::Uuid;

const SERVICE_TYPE: &str = "_surf-ace-demo._tcp.local.";
const FRAGMENT_BYTES: usize = 64 * 1024;

pub struct Connection {
    socket: WebSocket<MaybeTlsStream<TcpStream>>,
    pub fleet: Fleet,
}

enum ConnectFailure {
    Transport(String),
    Service(Value),
}

impl Connection {
    fn connect(url: &str, controller: &str) -> Result<Self, ConnectFailure> {
        let config = WebSocketConfig::default()
            .max_message_size(None)
            .max_frame_size(None);
        let (socket, _) = tungstenite::client::connect_with_config(url, Some(config), 0)
            .map_err(|error| ConnectFailure::Transport(error.to_string()))?;
        let mut connection = Self {
            socket,
            fleet: Fleet {
                id: String::new(),
                url: url.to_owned(),
            },
        };
        let response = connection
            .exchange(json!({"type": "hello", "role": "agent", "controllerId": controller}))
            .map_err(ConnectFailure::Transport)?;
        require_type(&response, "welcome").map_err(ConnectFailure::Service)?;
        connection.fleet.id = response["fleetId"]
            .as_str()
            .ok_or_else(|| {
                ConnectFailure::Service(failure("protocol_error", "welcome omitted fleetId"))
            })?
            .to_owned();
        Ok(connection)
    }

    fn set_nonblocking(&mut self, enabled: bool) -> io::Result<()> {
        let stream = match self.socket.get_mut() {
            MaybeTlsStream::Plain(stream) => stream,
            MaybeTlsStream::Rustls(stream) => &stream.sock,
            _ => return Err(io::Error::other("Unsupported WebSocket stream")),
        };
        stream.set_nonblocking(enabled)
    }

    fn service_control_frames(&mut self) -> Result<(), String> {
        self.set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let result = self.socket.read();
        self.set_nonblocking(false)
            .map_err(|error| error.to_string())?;
        match result {
            Ok(Message::Close(_)) => {
                let _ = self.socket.flush();
                Err("Fleet connection closed during upload".into())
            }
            Ok(_) => self.socket.flush().map_err(|error| error.to_string()),
            Err(tungstenite::Error::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                self.socket.flush().map_err(|error| error.to_string())
            }
            Err(error) => Err(error.to_string()),
        }
    }

    pub fn exchange(&mut self, mut request: Value) -> Result<Value, String> {
        let id = Uuid::new_v4().to_string();
        request["v"] = json!(1);
        request["id"] = json!(id);
        let text = request.to_string();
        if text.len() <= FRAGMENT_BYTES {
            self.socket
                .send(Message::Text(text.into()))
                .map_err(|error| error.to_string())?;
        } else {
            let mut parts = text.as_bytes().chunks(FRAGMENT_BYTES).peekable();
            let mut opcode = Data::Text;
            while let Some(part) = parts.next() {
                self.socket
                    .send(Message::Frame(Frame::message(
                        part.to_vec(),
                        OpCode::Data(opcode),
                        parts.peek().is_none(),
                    )))
                    .map_err(|error| error.to_string())?;
                opcode = Data::Continue;
                if parts.peek().is_some() {
                    self.service_control_frames()?;
                }
            }
        }
        loop {
            match self.socket.read().map_err(|error| error.to_string())? {
                Message::Text(text) => {
                    let response: Value =
                        serde_json::from_str(&text).map_err(|error| error.to_string())?;
                    if response["id"] != id {
                        continue;
                    }
                    if response["v"] != 1 || !response["type"].is_string() {
                        return Err("Invalid wire response".into());
                    }
                    return Ok(response);
                }
                Message::Ping(_) => self.socket.flush().map_err(|error| error.to_string())?,
                Message::Close(_) => {
                    let _ = self.socket.flush();
                    return Err("Fleet connection closed before the reply".into());
                }
                _ => {}
            }
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.socket.close(None);
    }
}

pub fn failure(code: &str, message: impl Into<String>) -> Value {
    json!({"v": 1, "type": "error", "code": code, "message": message.into()})
}

pub fn require_type(response: &Value, expected: &str) -> Result<(), Value> {
    match response["type"].as_str() {
        Some(actual) if actual == expected => Ok(()),
        Some("error") => Err(response.clone()),
        _ => Err(failure(
            "protocol_error",
            format!("Expected {expected} response"),
        )),
    }
}

pub fn locate(
    controller: &str,
    desired_fleet: Option<&str>,
    saved_urls: &[&str],
    allow_replacement: bool,
) -> Result<Connection, Value> {
    let hint = env::var("SURF_ACE_DEMO_URL").ok();
    if let Some(url) = &hint {
        let uri = url
            .as_str()
            .into_client_request()
            .map_err(|error| failure("invalid_service_url", error.to_string()))?;
        if !matches!(uri.uri().scheme_str(), Some("ws" | "wss")) || uri.uri().host().is_none() {
            return Err(failure(
                "invalid_service_url",
                "Use an absolute ws:// or wss:// URL",
            ));
        }
    }

    let mut urls = hint
        .iter()
        .map(String::as_str)
        .chain(saved_urls.iter().copied())
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    let mut replacement = None;
    let mut last_error = failure(
        "service_unavailable",
        "No demo fleet service was discovered",
    );
    let mut discovery = None;
    let mut search_started = false;
    loop {
        for url in urls.drain(..) {
            if !seen.insert(url.clone()) {
                continue;
            }
            match Connection::connect(&url, controller) {
                Ok(connection) if desired_fleet.is_none_or(|id| id == connection.fleet.id) => {
                    return Ok(connection);
                }
                Ok(connection) if allow_replacement && replacement.is_none() => {
                    replacement = Some(connection);
                }
                Ok(_) => {
                    last_error = failure("fleet_mismatch", "The service is in a different fleet")
                }
                Err(ConnectFailure::Transport(error)) => {
                    last_error = failure("service_unavailable", error);
                }
                Err(ConnectFailure::Service(error)) => return Err(error),
            }
        }
        let (_, receiver) = discovery.get_or_insert_with(|| {
            let daemon = ServiceDaemon::new().ok();
            let events = daemon
                .as_ref()
                .and_then(|daemon| daemon.browse(SERVICE_TYPE).ok());
            (daemon, events)
        });
        if let Some(events) = receiver {
            for event in events.iter() {
                match event {
                    ServiceEvent::SearchStarted(_) => {
                        // mdns-sd emits this for the initial query and again on
                        // retransmission. The latter ends our first browse round.
                        if search_started {
                            break;
                        }
                        search_started = true;
                    }
                    ServiceEvent::ServiceResolved(service) => {
                        for address in service.get_addresses() {
                            let authority = if address.to_string().contains(':') {
                                format!("[{address}]:{}", service.get_port())
                            } else {
                                format!("{address}:{}", service.get_port())
                            };
                            urls.push(format!("ws://{authority}/ws"));
                        }
                        if !urls.is_empty() {
                            break;
                        }
                    }
                    ServiceEvent::SearchStopped(_) => break,
                    _ => {}
                }
            }
            if !urls.is_empty() {
                continue;
            }
        }
        return replacement.ok_or(last_error);
    }
}
