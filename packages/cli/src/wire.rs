use crate::state::{self, Fleet};
use mdns_sd::{Receiver, ServiceDaemon, ServiceEvent};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashSet, VecDeque},
    env,
    fs::File,
    io::{self, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    path::Path,
    time::{Duration, Instant},
};
use tungstenite::{
    client::{uri_mode, IntoClientRequest},
    client_tls_with_config,
    error::UrlError,
    protocol::WebSocketConfig,
    stream::{MaybeTlsStream, Mode},
    HandshakeError, Message, WebSocket,
};
use uuid::Uuid;

const SERVICE_TYPE: &str = "_surf-ace-fleet._tcp.local.";
pub const PART_SIZE: usize = 64 * 1024;
pub const BROWSER_CONTROL_FEATURE_FLAG: &str = "SURF_ACE_FEATURE_BROWSER_CONTROL";
pub type Result<T> = std::result::Result<T, Value>;

pub fn browser_control_enabled() -> bool {
    match env::var(BROWSER_CONTROL_FEATURE_FLAG) {
        Ok(value) => {
            let trimmed = value.trim();
            trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
        }
        Err(_) => false,
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blob {
    pub transfer_id: Uuid,
    pub byte_length: String,
    pub media_type: String,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl Blob {
    pub fn read(value: &Value) -> Result<Self> {
        let blob: Self = serde_json::from_value(value.clone()).map_err(protocol)?;
        decimal(&blob.byte_length)?;
        if blob.sha256.len() != 64
            || !blob
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(protocol("Invalid blob digest"));
        }
        Ok(blob)
    }
}

pub fn failure(code: &str, message: impl ToString) -> Value {
    json!({"v":1,"type":"error","code":code,"message":message.to_string()})
}

pub fn protocol(message: impl ToString) -> Value {
    failure("protocol_error", message)
}

pub fn local(message: impl ToString) -> Value {
    failure("local_state_error", message)
}

fn transport(message: impl ToString) -> Value {
    failure("service_unavailable", message)
}

pub fn expect_type(message: Value, expected: &str) -> Result<Value> {
    match message["type"].as_str() {
        Some(kind) if kind == expected => Ok(message),
        Some("error") => Err(message),
        _ => Err(protocol(format!("Expected {expected} reply"))),
    }
}

pub fn decimal(value: &str) -> Result<u64> {
    value
        .parse::<u64>()
        .ok()
        .filter(|number| number.to_string() == value)
        .ok_or_else(|| protocol("Expected canonical unsigned decimal"))
}

fn decimal_field(message: &Value, field: &str) -> Result<u64> {
    decimal(
        message[field]
            .as_str()
            .ok_or_else(|| protocol(format!("Missing {field}")))?,
    )
}

// The service pings every open socket every 30 s, so a live connection receives
// bytes at least that often. A network that drops packets closes nothing; only
// this silence reveals it. Allow two missed pings and half an interval of delay.
// The desktop app uses the same numbers.
const SILENCE_CHECK: Duration = Duration::from_secs(5);
const SILENT_CHECKS_WHEN_OPEN: u32 = 15;
// Setting up a connection (TCP, TLS and WebSocket) has this long per address.
const CONNECT_LIMIT: Duration = Duration::from_secs(10);

/// A socket that fails once nothing has arrived for too long. When open, it counts
/// checks instead of elapsed time, so a stopped process or a sleeping computer adds
/// one check at most, and it counts bytes, so a slow transfer is not silence.
struct Link {
    tcp: TcpStream,
    early: VecDeque<u8>,
    connect_by: Option<Instant>,
    nonblocking: bool,
    lost: bool,
}

impl Link {
    fn connect(host: &str, port: u16) -> io::Result<Option<Self>> {
        for address in (host, port).to_socket_addrs()? {
            let connect_by = Instant::now() + CONNECT_LIMIT;
            if let Ok(tcp) = TcpStream::connect_timeout(&address, CONNECT_LIMIT) {
                tcp.set_nodelay(true)?;
                return Ok(Some(Self {
                    tcp,
                    early: VecDeque::new(),
                    connect_by: Some(connect_by),
                    nonblocking: false,
                    lost: false,
                }));
            }
        }
        Ok(None)
    }

    fn silence(&mut self) -> io::Error {
        self.lost = true;
        let message = match self.connect_by {
            Some(_) => "The connection to the fleet service was not set up within 10 seconds",
            None => "Nothing arrived from the fleet service for 75 seconds",
        };
        io::Error::new(io::ErrorKind::TimedOut, message)
    }

    /// Whether to wait for the network once more.
    fn may_wait(&self, silent: u32) -> io::Result<bool> {
        if let Some(connect_by) = self.connect_by {
            let left = connect_by.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(false);
            }
            self.wait_at_most(left)?;
        }
        Ok(!self.lost && silent < SILENT_CHECKS_WHEN_OPEN)
    }

    fn wait_at_most(&self, time: Duration) -> io::Result<()> {
        self.tcp.set_read_timeout(Some(time))?;
        self.tcp.set_write_timeout(Some(time))
    }

    fn connected(&mut self) -> io::Result<()> {
        self.connect_by = None;
        self.wait_at_most(SILENCE_CHECK)
    }

    fn set_nonblocking(&mut self, setting: bool) -> io::Result<()> {
        self.tcp.set_nonblocking(setting)?;
        self.nonblocking = setting;
        Ok(())
    }

    /// Keep what has arrived while a write waits for room.
    fn read_early(&mut self) -> io::Result<bool> {
        let mut bytes = [0; 4096];
        self.tcp.set_nonblocking(true)?;
        let received = self.tcp.read(&mut bytes);
        self.tcp.set_nonblocking(false)?;
        match received {
            Ok(0) => Err(io::ErrorKind::ConnectionReset.into()),
            Ok(count) => {
                self.early.extend(&bytes[..count]);
                Ok(true)
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
            Err(error) => Err(error),
        }
    }
}

impl Read for Link {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if !self.early.is_empty() {
            return self.early.read(buffer);
        }
        let mut silent = 0;
        while self.may_wait(silent)? {
            match self.tcp.read(buffer) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => (),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && !self.nonblocking => {
                    silent += 1;
                }
                result => return result,
            }
        }
        Err(self.silence())
    }
}

impl Write for Link {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let mut silent = 0;
        while self.may_wait(silent)? {
            match self.tcp.write(bytes) {
                Err(error) if error.kind() == io::ErrorKind::Interrupted => (),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock && !self.nonblocking => {
                    silent = if self.read_early()? { 0 } else { silent + 1 };
                }
                result => return result,
            }
        }
        Err(self.silence())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.tcp.flush()
    }
}

fn open(url: &str) -> std::result::Result<WebSocket<MaybeTlsStream<Link>>, tungstenite::Error> {
    let config = WebSocketConfig::default()
        .max_message_size(None)
        .max_frame_size(None);
    let request = url.into_client_request()?;
    let uri = request.uri();
    let host = uri.host().ok_or(UrlError::NoHostName)?;
    let port = uri.port_u16().unwrap_or(match uri_mode(uri)? {
        Mode::Plain => 80,
        Mode::Tls => 443,
    });
    let link = Link::connect(host.trim_matches(['[', ']']), port)?
        .ok_or_else(|| UrlError::UnableToConnect(uri.to_string()))?;
    let (mut socket, _) =
        client_tls_with_config(request, link, Some(config), None).map_err(|error| match error {
            HandshakeError::Failure(error) => error,
            HandshakeError::Interrupted(_) => unreachable!("The handshake blocks"),
        })?;
    if let Some(link) = link_of(&mut socket) {
        link.connected()?;
    }
    Ok(socket)
}

fn link_of(socket: &mut WebSocket<MaybeTlsStream<Link>>) -> Option<&mut Link> {
    match socket.get_mut() {
        MaybeTlsStream::Plain(link) => Some(link),
        MaybeTlsStream::Rustls(stream) => Some(&mut stream.sock),
        _ => None,
    }
}

enum Input {
    Text(Value),
    Binary(Vec<u8>),
}

pub struct Connection {
    socket: WebSocket<MaybeTlsStream<Link>>,
    inbox: VecDeque<Value>,
    pub fleet: Fleet,
}

impl Connection {
    pub fn probe(url: &str, controller: &str) -> Result<Self> {
        Self::join(url, controller, None)
    }

    pub fn join(url: &str, controller: &str, fleet: Option<&str>) -> Result<Self> {
        let socket = open(url).map_err(transport)?;
        let mut connection = Self {
            socket,
            inbox: VecDeque::new(),
            fleet: Fleet {
                id: String::new(),
                url: url.to_owned(),
            },
        };
        let welcome = expect_type(connection.exchange(json!({
            "type":"hello","role":"agent","controllerId":controller,"fleetId":fleet,
            "build":{
                "version":env!("SURF_ACE_BUILD_VERSION"),
                "commit":env!("SURF_ACE_BUILD_COMMIT"),
                "platform":std::env::consts::OS,
            },
            "capabilities":{"actions":[],"contentKinds":[],"annotations":["consume"],"notes":["store-v1"],"binaryParts":true},
        }))?, "welcome")?;
        connection.fleet.id = welcome["fleetId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| protocol("Welcome omitted fleetId"))?
            .to_owned();
        Ok(connection)
    }

    fn send_json(&mut self, mut message: Value) -> Result<()> {
        message["v"] = json!(1);
        self.socket
            .send(Message::text(message.to_string()))
            .map_err(transport)
    }

    pub fn send_request(&mut self, mut request: Value) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        request["id"] = json!(id);
        self.send_json(request)?;
        Ok(id)
    }

    fn frame(&mut self, frame: Message) -> Result<Option<Input>> {
        match frame {
            Message::Text(text) => {
                let message: Value = serde_json::from_str(&text).map_err(protocol)?;
                if message["v"] != 1 || !message["type"].is_string() {
                    return Err(protocol("Invalid wire envelope"));
                }
                Ok(Some(Input::Text(message)))
            }
            Message::Binary(bytes) => Ok(Some(Input::Binary(bytes.to_vec()))),
            Message::Ping(_) => {
                self.socket.flush().map_err(transport)?;
                Ok(None)
            }
            Message::Close(_) => {
                let _ = self.socket.flush();
                Err(transport("Fleet connection closed"))
            }
            _ => Ok(None),
        }
    }

    fn receive(&mut self) -> Result<Input> {
        loop {
            let frame = self.socket.read().map_err(transport)?;
            if let Some(input) = self.frame(frame)? {
                return Ok(input);
            }
        }
    }

    fn queued_text(&mut self, id: Option<&str>) -> Option<Value> {
        match id {
            None => self.inbox.pop_front(),
            Some(id) => {
                let index = self.inbox.iter().position(|message| message["id"] == id)?;
                self.inbox.remove(index)
            }
        }
    }

    fn read_text(&mut self, id: Option<&str>) -> Result<Value> {
        if let Some(message) = self.queued_text(id) {
            return Ok(message);
        }
        loop {
            match self.receive()? {
                Input::Text(message) if id.is_none_or(|id| message["id"] == id) => {
                    return Ok(message)
                }
                Input::Text(message) => self.inbox.push_back(message),
                Input::Binary(_) => {
                    return Err(protocol("Unexpected binary part before transfer credit"))
                }
            }
        }
    }

    pub fn reply(&mut self, id: &str) -> Result<Value> {
        self.read_text(Some(id))
    }

    pub fn event(&mut self) -> Result<Value> {
        self.read_text(None)
    }

    pub fn exchange(&mut self, request: Value) -> Result<Value> {
        let id = self.send_request(request)?;
        self.reply(&id)
    }

    fn nonblocking(&mut self, setting: bool) -> io::Result<()> {
        link_of(&mut self.socket)
            .ok_or_else(|| io::Error::other("Unsupported WebSocket stream"))?
            .set_nonblocking(setting)
    }

    fn yield_to_control(&mut self) -> Result<()> {
        self.nonblocking(true).map_err(transport)?;
        let received = self.socket.read();
        self.nonblocking(false).map_err(transport)?;
        match received {
            Ok(message) => match self.frame(message)? {
                Some(Input::Text(message)) => self.inbox.push_back(message),
                Some(Input::Binary(_)) => return Err(protocol("Unexpected incoming transfer")),
                None => (),
            },
            Err(tungstenite::Error::Io(error)) if error.kind() == io::ErrorKind::WouldBlock => {
                self.socket.flush().map_err(transport)?;
            }
            Err(error) => return Err(transport(error)),
        }
        Ok(())
    }

    pub fn upload(
        &mut self,
        exchange: &str,
        request: &state::Request,
        blob: &Blob,
        path: &Path,
    ) -> Result<Option<Value>> {
        let length = decimal(&blob.byte_length)?;
        let transfer = blob.transfer_id.to_string();
        let mut file = File::open(path).map_err(local)?;
        let mut offset = 0;
        let mut part = vec![0; PART_SIZE + 24];
        part[..16].copy_from_slice(blob.transfer_id.as_bytes());
        let request_id = request.id.to_string();
        let upload_control = |message: &Value| {
            message["transferId"] == transfer
                || (message["id"] == exchange
                    && (message["type"] != "result"
                        || message["state"] != "pending"
                        || message["controllerId"] != request.controller_id
                        || message["requestId"] != request_id))
        };
        loop {
            let index = self.inbox.iter().position(&upload_control);
            let flow = match index.and_then(|index| self.inbox.remove(index)) {
                Some(message) => message,
                None => match self.receive()? {
                    Input::Text(message) if upload_control(&message) => message,
                    Input::Text(message) => {
                        self.inbox.push_back(message);
                        continue;
                    }
                    Input::Binary(_) => return Err(protocol("Unexpected incoming transfer")),
                },
            };
            match flow["type"].as_str() {
                Some("error" | "transfer.abort") => return Err(flow),
                Some("result")
                    if matches!(
                        flow["state"].as_str(),
                        Some("failed" | "superseded" | "not_committed")
                    ) =>
                {
                    return Ok(Some(flow));
                }
                Some("transfer.complete")
                    if offset == length && decimal_field(&flow, "byteLength")? == length =>
                {
                    return Ok(None);
                }
                Some("transfer.ready") if decimal_field(&flow, "nextOffset")? == offset => {
                    let credit = decimal_field(&flow, "bytes")?.min(length - offset);
                    let end = offset + credit;
                    while offset < end {
                        let count = (end - offset).min(PART_SIZE as u64) as usize;
                        part[16..24].copy_from_slice(&offset.to_be_bytes());
                        file.read_exact(&mut part[24..24 + count]).map_err(local)?;
                        self.socket
                            .send(Message::binary(part[..24 + count].to_vec()))
                            .map_err(transport)?;
                        offset += count as u64;
                        self.yield_to_control()?;
                        if self.inbox.iter().any(|message| {
                            upload_control(message)
                                && matches!(
                                    message["type"].as_str(),
                                    Some("error" | "result" | "transfer.abort")
                                )
                        }) {
                            break;
                        }
                    }
                }
                _ => return Err(protocol("Invalid upload flow message")),
            }
        }
    }

    pub fn download(
        &mut self,
        blob: &Blob,
        path: &Path,
        geometry: Option<(u64, u64)>,
    ) -> Result<()> {
        let length = decimal(&blob.byte_length)?;
        let mut file = state::temporary(path).map_err(local)?;
        let mut digest = Sha256::new();
        let mut offset = 0;
        loop {
            let credit = (length - offset).min(PART_SIZE as u64);
            self.send_json(json!({
                "type":"transfer.ready","transferId":blob.transfer_id,
                "nextOffset":offset.to_string(),"bytes":credit.to_string(),
            }))?;
            let end = offset + credit;
            while offset < end {
                match self.receive()? {
                    Input::Binary(part) => {
                        if part.len() <= 24
                            || &part[..16] != blob.transfer_id.as_bytes()
                            || part[16..24] != offset.to_be_bytes()
                            || (part.len() - 24) as u64 > end - offset
                        {
                            return Err(protocol("Invalid binary transfer part"));
                        }
                        file.write_all(&part[24..]).map_err(local)?;
                        digest.update(&part[24..]);
                        offset += (part.len() - 24) as u64;
                    }
                    Input::Text(message)
                        if message["type"] == "transfer.abort"
                            && message["transferId"] == blob.transfer_id.to_string() =>
                    {
                        return Err(message)
                    }
                    Input::Text(message) => self.inbox.push_back(message),
                }
            }
            if offset == length {
                break;
            }
        }
        let integrity = if format!("{:x}", digest.finalize()) != blob.sha256 {
            Err("Transfer SHA-256 mismatch".to_owned())
        } else if let Some(geometry) = geometry {
            verify_png(file.path(), geometry)
        } else {
            Ok(())
        };
        if let Err(message) = integrity {
            let _ = self.send_json(json!({
                "type":"transfer.abort","transferId":blob.transfer_id,
                "code":"transfer_integrity","message":message,
            }));
            return Err(failure("transfer_integrity", message));
        }
        state::finish_file(file, path).map_err(local)?;
        // The verified file remains available if the peer loses our receipt.
        let _ = self.send_json(json!({"type":"transfer.complete","transferId":blob.transfer_id,"byteLength":blob.byte_length}));
        Ok(())
    }
}

fn verify_png(path: &Path, (width, height): (u64, u64)) -> std::result::Result<(), String> {
    let file = File::open(path).map_err(|error| error.to_string())?;
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_limits(png::Limits { bytes: usize::MAX });
    let mut reader = decoder.read_info().map_err(|error| error.to_string())?;
    let info = reader.info();
    if (u64::from(info.width), u64::from(info.height)) != (width, height) {
        return Err("PNG geometry does not match the capture receipt".into());
    }
    while reader
        .next_row()
        .map_err(|error| error.to_string())?
        .is_some()
    {}
    reader.finish().map_err(|error| error.to_string())
}

impl Drop for Connection {
    fn drop(&mut self) {
        let _ = self.socket.close(None);
    }
}

pub fn service_url(url: &str) -> Result<String> {
    let request = url
        .into_client_request()
        .map_err(|error| failure("invalid_service_url", error))?;
    if !matches!(request.uri().scheme_str(), Some("ws" | "wss")) || request.uri().host().is_none() {
        return Err(failure(
            "invalid_service_url",
            "Use an absolute ws:// or wss:// URL",
        ));
    }
    Ok(request.uri().to_string())
}

struct Discovery {
    daemon: Option<ServiceDaemon>,
    events: Option<Receiver<ServiceEvent>>,
}

impl Discovery {
    fn start() -> Self {
        let daemon = ServiceDaemon::new().ok();
        let events = daemon
            .as_ref()
            .and_then(|daemon| daemon.browse(SERVICE_TYPE).ok());
        Self { daemon, events }
    }
}

// Dropping a daemon's handle leaves its thread and sockets open.
impl Drop for Discovery {
    fn drop(&mut self) {
        if let Some(daemon) = &self.daemon {
            let _ = daemon.shutdown();
        }
    }
}

pub fn locate(
    hint: Option<&str>,
    controller: &str,
    desired_fleet: Option<&str>,
    saved: &[&str],
) -> Result<Connection> {
    let env_hint = env::var("SURF_ACE_URL").ok();
    let mut urls = hint
        .or(env_hint.as_deref())
        .into_iter()
        .chain(saved.iter().copied())
        .map(service_url)
        .collect::<Result<Vec<_>>>()?;
    let mut seen = HashSet::new();
    let mut saw_other = false;
    let mut last_error = transport("No fleet service was discovered");
    let mut discovery: Option<Discovery> = None;
    let mut search_started = false;
    loop {
        for url in urls.drain(..) {
            if !seen.insert(url.clone()) {
                continue;
            }
            match Connection::probe(&url, controller) {
                Ok(connection) if desired_fleet.is_none_or(|id| id == connection.fleet.id) => {
                    return Ok(connection)
                }
                Ok(_) => saw_other = true,
                Err(error) if error["code"] == "fleet_mismatch" => saw_other = true,
                Err(error) => last_error = error,
            }
        }
        if let Some(events) = &discovery.get_or_insert_with(Discovery::start).events {
            for event in events.iter() {
                match event {
                    ServiceEvent::SearchStarted(_) => {
                        // First retransmission ends the first browse round.
                        if search_started {
                            break;
                        }
                        search_started = true;
                    }
                    ServiceEvent::ServiceResolved(service) => {
                        if service.get_property_val_str("v") != Some("1") {
                            continue;
                        }
                        let scheme = service.get_property_val_str("scheme").unwrap_or("ws");
                        let path = service.get_property_val_str("path").unwrap_or("/ws");
                        for address in service.get_addresses() {
                            let addr = address.to_string();
                            let authority = if addr.contains(':') {
                                format!("[{addr}]")
                            } else {
                                addr
                            };
                            if let Ok(url) = service_url(&format!(
                                "{scheme}://{authority}:{}{path}",
                                service.get_port()
                            )) {
                                urls.push(url);
                            }
                        }
                        if !urls.is_empty() {
                            break;
                        }
                    }
                    ServiceEvent::SearchStopped(_) => break,
                    _ => (),
                }
            }
            if !urls.is_empty() {
                continue;
            }
        }
        return Err(if saw_other {
            failure(
                "fleet_mismatch",
                "No reachable service belongs to the saved fleet",
            )
        } else {
            last_error
        });
    }
}
