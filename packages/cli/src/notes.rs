//! Harness-independent Notes consumer. Permanent write identities live in CLI state.
use crate::{
    state::{self, State},
    wire::{self, expect_type, failure, local, protocol, Blob, Connection, Result},
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

fn usage() -> Value {
    failure("usage", "Run surf-ace help notes for syntax")
}

struct Input {
    action: String,
    args: Vec<String>,
    flags: BTreeMap<String, String>,
}
impl Input {
    fn parse(words: &[String]) -> Result<Self> {
        let mut input = Self {
            action: words.get(1).ok_or_else(usage)?.clone(),
            args: vec![],
            flags: BTreeMap::new(),
        };
        let mut tail = &words[2..];
        while let Some(word) = tail.first() {
            if word == "--" {
                input.args.extend_from_slice(&tail[1..]);
                break;
            }
            if word.starts_with("--") {
                if word == "--unassigned" {
                    input.flags.insert(word.clone(), "true".into());
                    tail = &tail[1..];
                    continue;
                }
                let value = tail.get(1).filter(|v| !v.is_empty()).ok_or_else(usage)?;
                if input.flags.insert(word.clone(), value.clone()).is_some() {
                    return Err(usage());
                }
                tail = &tail[2..];
            } else {
                input.args.push(word.clone());
                tail = &tail[1..];
            }
        }
        let (count, allowed): (usize, &[&str]) = match input.action.as_str() {
            "list" | "wait" => (
                0,
                &[
                    "--state",
                    "--status",
                    "--unassigned",
                    "--conversation-ref",
                    "--responder-id",
                ],
            ),
            "get" => (1, &["--revision"]),
            "request" => (1, &[]),
            "accept" => (
                1,
                &[
                    "--responder-id",
                    "--acceptance-id",
                    "--accepting-conversation-ref",
                ],
            ),
            "reply" => (2, &["--responder-id", "--reply-id", "--acceptance-id"]),
            "retry" => (1, &[]),
            "pending" => (0, &[]),
            "bridge" => (0, &["--tightbeam"]),
            _ => return Err(usage()),
        };
        if input.args.len() != count
            || input.args.iter().any(String::is_empty)
            || input
                .flags
                .keys()
                .any(|key| !allowed.contains(&key.as_str()))
        {
            return Err(usage());
        }
        if input.action == "bridge"
            && input.flags.get("--tightbeam").map(String::as_str) != Some("enabled")
        {
            return Err(usage());
        }
        Ok(input)
    }
    fn filter(&self) -> Value {
        let mut filter = json!({});
        for (flag, key) in [
            ("--state", "state"),
            ("--status", "status"),
            ("--conversation-ref", "conversationRef"),
            ("--responder-id", "responderId"),
        ] {
            if let Some(value) = self.flags.get(flag) {
                filter[key] = json!(value);
            }
        }
        if self.flags.contains_key("--unassigned") {
            filter["unassigned"] = json!(true);
        }
        filter
    }
}
pub fn validate(words: &[String]) -> Result<()> {
    Input::parse(words).map(|_| ())
}

fn interrupted(error: &Value) -> bool {
    matches!(
        error["code"].as_str(),
        Some("service_unavailable" | "transfer_interrupted")
    )
}
fn reconnect(
    state: &State,
    old: &Connection,
    controller: &str,
    hint: Option<&str>,
) -> Result<Connection> {
    let mut delay = 250u64;
    loop {
        if state
            .fleet()
            .map_err(local)?
            .is_none_or(|f| f.id != old.fleet.id)
        {
            return Err(failure(
                "fleet_mismatch",
                "Select the original fleet to resume Notes",
            ));
        }
        thread::sleep(Duration::from_millis(
            (Uuid::new_v4().as_u128() % u128::from(delay + 1)) as u64,
        ));
        match wire::locate(hint, controller, Some(&old.fleet.id), &[&old.fleet.url]) {
            Ok(next) => return Ok(next),
            Err(error) if interrupted(&error) => delay = (delay * 2).min(30_000),
            Err(error) => return Err(error),
        }
    }
}
fn committed(connection: &mut Connection, message: Value) -> Result<Value> {
    let operation = message["type"]
        .as_str()
        .unwrap_or("")
        .trim_start_matches("notes.")
        .to_owned();
    let entity = match operation.as_str() {
        "reply" => message["replyId"].clone(),
        "accept" => message
            .get("acceptanceId")
            .cloned()
            .unwrap_or_else(|| message["requestId"].clone()),
        "requeue" => message["retirementId"].clone(),
        _ => message["requestId"].clone(),
    };
    let value = expect_type(connection.exchange(message)?, "notes.committed")?;
    if value["receipt"]["operation"] != operation || value["receipt"]["entityId"] != entity {
        return Err(protocol("Mismatched Notes receipt"));
    }
    if operation == "requeue" && !value["receipt"]["applied"].is_boolean() {
        return Err(protocol("Retirement receipt omitted applied"));
    }
    Ok(value)
}
fn write(state: &State, connection: &mut Connection, operation: &Value) -> Result<Value> {
    if operation["fleetId"] != connection.fleet.id {
        return Err(failure(
            "fleet_mismatch",
            "Retry Notes writes in their original fleet",
        ));
    }
    let mut result = match committed(connection, operation["message"].clone()) {
        Ok(result) => result,
        Err(mut error) => {
            error["operationId"] = operation["operationId"].clone();
            if interrupted(&error) || error["code"] == "protocol_error" {
                error["state"] = json!("unknown");
                error["recovery"] = json!(format!(
                    "surf-ace {}notes retry {}",
                    state.option(),
                    operation["operationId"].as_str().unwrap_or("")
                ));
            }
            if operation["message"]["type"] == "notes.reply" && error["code"] == "notes_conflict" {
                state::save_json(
                    &state.notes_path(operation["operationId"].as_str().ok_or_else(usage)?),
                    &json!({"operation":operation,"result":error}),
                )
                .map_err(local)?;
            }
            return Err(error);
        }
    };
    result["operationId"] = operation["operationId"].clone();
    state::save_json(
        &state.notes_path(operation["operationId"].as_str().ok_or_else(usage)?),
        &json!({"operation": operation, "result":result}),
    )
    .map_err(local)?;
    Ok(result)
}
fn get(
    state: &State,
    connection: &mut Connection,
    note: &str,
    revision: Option<&str>,
) -> Result<Value> {
    let mut message = json!({"type":"notes.get","noteId":note});
    if let Some(revision) = revision {
        message["revisionId"] = json!(revision);
    }
    let mut value = expect_type(connection.exchange(message)?, "notes.got")?;
    if value["note"]["noteId"] != note {
        return Err(protocol("Mismatched note"));
    }
    let revisions = value["revisions"]
        .as_array_mut()
        .ok_or_else(|| protocol("Missing Notes revisions"))?;
    if let Some(revision) = revision {
        if revisions.len() != 1 || revisions[0]["revisionId"] != revision {
            return Err(protocol("Missing exact sent revision"));
        }
    }
    for saved in revisions {
        let views = saved["views"]
            .as_array_mut()
            .ok_or_else(|| protocol("Missing Notes views"))?;
        for view in views {
            for (field, path_field) in [
                ("cleanImage", "cleanImagePath"),
                ("markedPreview", "markedPreviewPath"),
            ] {
                let asset = view[field].clone();
                view[path_field] = download_asset(state, connection, asset)?;
            }
        }
        if let Some(legacy) = saved.get_mut("legacy") {
            legacy["cleanImagePath"] =
                download_asset(state, connection, legacy["cleanImage"].clone())?;
        }
    }
    Ok(value)
}

fn download_asset(state: &State, connection: &mut Connection, asset: Value) -> Result<Value> {
    let response = expect_type(
        connection.exchange(json!({"type":"notes.asset.get","asset":asset}))?,
        "notes.asset",
    )?;
    let blob = Blob::read(&response["asset"])?;
    if json!(blob.sha256) != asset["sha256"]
        || json!(blob.byte_length) != asset["byteLength"]
        || json!(blob.media_type) != asset["mediaType"]
    {
        return Err(protocol("Mismatched Notes asset"));
    }
    let path = state.annotation_image(&blob.sha256);
    connection.download(&blob, &path, None)?;
    Ok(json!(path))
}

fn own_reply_claim(
    state: &State,
    connection: &mut Connection,
    request: &str,
    responder: &str,
) -> Result<Option<String>> {
    let denied = || {
        failure("notes_not_accepted", "No confirmed acceptance for this request and responder in this state root. Reconcile your saved accept, accept the work, or deliberately supply --acceptance-id.")
    };
    let listed = expect_type(
        connection.exchange(json!({"type":"notes.list"}))?,
        "notes.listed",
    )?;
    let current = listed["requests"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["requestId"] == request))
        .ok_or_else(denied)?;
    let Some(claim) = current["acceptanceId"].as_str() else {
        // Compatibility for a current legacy ID-less owner; never adopt an explicit foreign claim.
        return if current["responderId"] == responder
            && matches!(current["status"].as_str(), Some("accepted" | "answered"))
        {
            Ok(None)
        } else {
            Err(denied())
        };
    };
    for entry in std::fs::read_dir(state.notes_path("").parent().unwrap()).map_err(local)? {
        let path = entry.map_err(local)?.path();
        if !path.extension().is_some_and(|ext| ext == "json") {
            continue;
        }
        let saved: Value = state::read_optional(&path)
            .map_err(local)?
            .unwrap_or(Value::Null);
        let operation = &saved["operation"];
        let message = &operation["message"];
        let result = &saved["result"];
        if operation["fleetId"] == connection.fleet.id
            && message["type"] == "notes.accept"
            && message["requestId"] == request
            && message["responderId"] == responder
            && message["acceptanceId"] == claim
            && result["type"] == "notes.committed"
            && result["receipt"]["operation"] == "accept"
            && result["receipt"]["entityId"] == claim
        {
            return Ok(Some(claim.to_owned()));
        }
    }
    Err(denied())
}

pub fn pending(state: &State) -> Result<Value> {
    let fleet = state.fleet().map_err(local)?;
    let mut operations = vec![];
    for entry in std::fs::read_dir(state.notes_path("").parent().unwrap()).map_err(local)? {
        let path = entry.map_err(local)?.path();
        if path.extension().is_some_and(|e| e == "json") {
            let value: Value = state::read_optional(&path)
                .map_err(local)?
                .unwrap_or(Value::Null);
            if value.get("result").is_none()
                && fleet
                    .as_ref()
                    .is_some_and(|f| value["operation"]["fleetId"] == f.id)
            {
                operations.push(value["operation"].clone());
            }
        }
    }
    Ok(json!({"v":1,"type":"notes.pending","operations":operations}))
}

pub fn run(
    state: &State,
    mut connection: Connection,
    controller: &str,
    hint: Option<&str>,
    words: &[String],
) -> Result<Option<Value>> {
    let input = Input::parse(words)?;
    let arg = || input.args.first().map(String::as_str).unwrap_or("");
    let result = match input.action.as_str() {
        "list" => expect_type(
            connection.exchange(json!({"type":"notes.list", "filter":input.filter()}))?,
            "notes.listed",
        )?,
        "get" => get(
            state,
            &mut connection,
            arg(),
            input.flags.get("--revision").map(String::as_str),
        )?,
        "request" => {
            let listed = expect_type(
                connection.exchange(json!({"type":"notes.list"}))?,
                "notes.listed",
            )?;
            let request = listed["requests"]
                .as_array()
                .and_then(|rs| rs.iter().find(|r| r["requestId"] == arg()))
                .ok_or_else(|| failure("request_not_found", "No such Notes request"))?;
            get(
                state,
                &mut connection,
                request["noteId"]
                    .as_str()
                    .ok_or_else(|| protocol("Missing noteId"))?,
                Some(
                    request["revisionId"]
                        .as_str()
                        .ok_or_else(|| protocol("Missing revisionId"))?,
                ),
            )?
        }
        "accept" | "reply" => {
            let id = Uuid::new_v4().to_string();
            let responder = input
                .flags
                .get("--responder-id")
                .map(String::as_str)
                .unwrap_or(controller);
            let mut message = json!({"type":format!("notes.{}", input.action), "requestId":arg(), "responderId":responder});
            if input.action == "accept" {
                message["acceptanceId"] = json!(input
                    .flags
                    .get("--acceptance-id")
                    .cloned()
                    .unwrap_or_else(|| id.clone()));
                if let Some(reference) = input.flags.get("--accepting-conversation-ref") {
                    message["acceptingConversationRef"] = json!(reference);
                }
            }
            if input.action == "reply" {
                let acceptance = if let Some(id) = input.flags.get("--acceptance-id") {
                    Some(id.clone())
                } else {
                    own_reply_claim(state, &mut connection, arg(), responder)?
                };
                if let Some(id) = acceptance {
                    message["acceptanceId"] = json!(id);
                }
                message["replyId"] = json!(input
                    .flags
                    .get("--reply-id")
                    .cloned()
                    .unwrap_or_else(|| id.clone()));
                message["text"] = json!(input.args[1]);
            }
            let operation =
                json!({"operationId":id,"fleetId":connection.fleet.id,"message":message});
            state::save_json(&state.notes_path(&id), &json!({"operation":operation}))
                .map_err(local)?;
            write(state, &mut connection, &operation)?
        }
        "retry" => {
            let record: Value = state::read_optional(&state.notes_path(arg()))
                .map_err(local)?
                .ok_or_else(|| {
                    failure(
                        "operation_not_found",
                        "Use an operationId from notes pending",
                    )
                })?;
            write(state, &mut connection, &record["operation"])?
        }
        "pending" => pending(state)?,
        "wait" => loop {
            match connection
                .exchange(json!({"type":"notes.wait", "filter":input.filter()}))
                .and_then(|v| expect_type(v, "notes.available"))
            {
                Ok(value) => break value,
                Err(error) if interrupted(&error) => {
                    connection = reconnect(state, &connection, controller, hint)?
                }
                Err(error) => return Err(error),
            }
        },
        "bridge" => return bridge(state, connection, controller, hint),
        _ => return Err(usage()),
    };
    Ok(Some(result))
}

fn tightbeam(args: &[&str]) -> Result<Value> {
    let output = std::process::Command::new("tightbeam")
        .args(args)
        .output()
        .map_err(local)?;
    if !output.status.success() {
        // Keep diagnostics local; only the supported terminal retirement code changes routing.
        let diagnostic = String::from_utf8_lossy(&output.stderr);
        if diagnostic
            .lines()
            .rev()
            .find_map(|line| serde_json::from_str::<Value>(line).ok())
            .is_some_and(|value| value["error"]["code"] == "session_retired")
        {
            return Err(failure(
                "session_retired",
                "The exact captured destination has retired",
            ));
        }
        return Err(failure(
            "bridge_failed",
            "Tightbeam command failed; pending work remains in the Notes store",
        ));
    }
    serde_json::from_slice(&output.stdout).map_err(protocol)
}
fn exact_destination(reference: &Value) -> Option<&str> {
    let reference = reference.as_str()?;
    let destination = reference.strip_prefix("tightbeam:").unwrap_or(reference);
    destination.starts_with("agent:").then_some(destination)
}

fn reconcile_acceptance(
    state: &State,
    connection: &mut Connection,
    request: &Value,
    sessions: &[Value],
    authority: &str,
) -> Result<bool> {
    let Some(destination) = exact_destination(&request["acceptingConversationRef"]) else {
        return Ok(false);
    };
    let Some(acceptance_id) = request["acceptanceId"].as_str() else {
        return Ok(false);
    };
    // ID-less legacy claims cannot be released; never derive ownership from the captured route.
    let expected = json!({"requestId":request["requestId"],"acceptanceId":acceptance_id,
        "responderId":request["responderId"],"acceptingConversationRef":request["acceptingConversationRef"]});
    let key = format!("accepting:{}:{}", connection.fleet.id, expected);
    let path = state.notes_path(&key);
    let mut observed: Value = state::read_optional(&path)
        .map_err(local)?
        .unwrap_or_else(|| json!({}));
    if sessions
        .iter()
        .any(|session| session["sessionKey"] == destination && session["state"] == "active")
    {
        observed["authority"] = json!(authority);
        observed["visible"] = json!(true);
        state::save_json(&path, &observed).map_err(local)?;
        return Ok(true);
    }
    // Missing under a new/unknown authority, or never positively seen, is not retirement.
    if observed["authority"] != authority || observed["visible"] != true {
        return Ok(true);
    }
    if observed.get("result").is_some() {
        return Ok(false);
    }
    let retirement = observed["retirementId"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    observed["retirementId"] = json!(retirement);
    state::save_json(&path, &observed).map_err(local)?;
    let operation_path = state.notes_path(&retirement);
    let operation = match state::read_optional::<Value>(&operation_path).map_err(local)? {
        Some(saved) => saved["operation"].clone(),
        None => {
            let mut message = expected;
            message["type"] = json!("notes.requeue");
            message["retirementId"] = json!(retirement);
            message["retired"] = json!(true);
            let operation =
                json!({"operationId":retirement,"fleetId":connection.fleet.id,"message":message});
            state::save_json(&operation_path, &json!({"operation":operation})).map_err(local)?;
            operation
        }
    };
    let result = write(state, connection, &operation)?;
    observed["result"] = result.clone();
    state::save_json(&path, &observed).map_err(local)?;
    println!(
        "{}",
        json!({"v":1,"type":"notes.bridge.retirement","requestId":request["requestId"],
        "acceptanceId":request["acceptanceId"],"retirementId":retirement,"receipt":result["receipt"]})
    );
    Ok(false)
}

// The installed Tightbeam interface has no advertised retirement event. Keep
// Notes delivery responsive while bounded destination lookups can requeue retired routes.
const BRIDGE_RECONCILE_INTERVAL: Duration = Duration::from_secs(30);

fn bridge_changes(
    state: State,
    mut connection: Connection,
    controller: String,
    hint: Option<String>,
    events: mpsc::Sender<Result<()>>,
) {
    let mut sequence = "0".to_owned();
    loop {
        let observed = connection
            .exchange(json!({"type":"notes.changes", "after":sequence, "wait":true}))
            .and_then(|value| expect_type(value, "notes.changed"));
        match observed {
            Ok(value) => {
                let Some(next) = value["sequence"].as_str() else {
                    let _ = events.send(Err(protocol("Missing Notes sequence")));
                    return;
                };
                sequence = next.to_owned();
                if events.send(Ok(())).is_err() {
                    return;
                }
            }
            Err(error) if interrupted(&error) => {
                match reconnect(&state, &connection, &controller, hint.as_deref()) {
                    Ok(next) => {
                        connection = next;
                        sequence = "0".into();
                    }
                    Err(error) => {
                        let _ = events.send(Err(error));
                        return;
                    }
                }
            }
            Err(error) => {
                let _ = events.send(Err(error));
                return;
            }
        }
    }
}

fn bridge(
    state: &State,
    connection: Connection,
    controller: &str,
    hint: Option<&str>,
) -> Result<Option<Value>> {
    let fleet = connection.fleet.id.clone();
    let service_url = connection.fleet.url.clone();
    // The only idle connection belongs to the reader, which services heartbeats.
    let monitor = connection;
    let (events, changes) = mpsc::channel();
    let reader_state = state.clone();
    let reader_controller = controller.to_owned();
    let reader_hint = hint.map(str::to_owned);
    thread::spawn(move || {
        bridge_changes(
            reader_state,
            monitor,
            reader_controller,
            reader_hint,
            events,
        )
    });
    let mut reconcile_outstanding = false;
    let mut reconcile_at = Instant::now();
    let mut bridge_delay = 250u64;
    loop {
        let changed = if reconcile_outstanding {
            match changes.recv_timeout(reconcile_at.saturating_duration_since(Instant::now())) {
                Ok(event) => event,
                Err(mpsc::RecvTimeoutError::Timeout) => Ok(()),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    Err(protocol("Notes changes reader stopped"))
                }
            }
        } else {
            changes
                .recv()
                .map_err(|_| protocol("Notes changes reader stopped"))?
        };
        changed?;
        let round = (|| -> Result<bool> {
            if state
                .fleet()
                .map_err(local)?
                .is_none_or(|selected| selected.id != fleet)
            {
                return Err(failure(
                    "fleet_mismatch",
                    "Select the original fleet to resume Notes",
                ));
            }
            // Command sockets exist only while their replies are being consumed.
            let mut connection = wire::locate(hint, controller, Some(&fleet), &[&service_url])?;
            let listed = expect_type(
                connection
                    .exchange(json!({"type":"notes.list", "filter":{"status":"outstanding"}}))?,
                "notes.listed",
            )?;
            let requests = listed["requests"]
                .as_array()
                .ok_or_else(|| protocol("Missing Notes requests"))?;
            let routable = |request: &&Value| match request["status"].as_str() {
                Some("accepted") => {
                    request["acceptanceId"].is_string()
                        && exact_destination(&request["acceptingConversationRef"]).is_some()
                }
                Some("pending") => {
                    request["unassigned"] != true
                        && exact_destination(&request["conversationRef"]).is_some()
                }
                _ => false,
            };
            if !requests.iter().any(|request| routable(&request)) {
                return Ok(false);
            }
            let mut pending_routes = false;
            let identity = tightbeam(&["identity", "current"])?;
            let authority = identity["sessionKey"]
                .as_str()
                .filter(|key| !key.is_empty())
                .ok_or_else(|| {
                    failure(
                        "bridge_failed",
                        "Exact read principal is unknown; keep requests pending",
                    )
                })?;
            let sessions = tightbeam(&["list"])?;
            let sessions = sessions["sessions"]
                .as_array()
                .ok_or_else(|| protocol("Missing Tightbeam sessions"))?;
            for request in requests.iter().filter(routable) {
                if request["status"] == "accepted" {
                    pending_routes |=
                        reconcile_acceptance(state, &mut connection, request, sessions, authority)?;
                    continue;
                }
                let reference = request["conversationRef"].as_str().unwrap_or("");
                let destination = reference.strip_prefix("tightbeam:").unwrap_or(reference);
                // Other harness references remain available to their own notes wait consumers.
                if !destination.starts_with("agent:") {
                    continue;
                }
                let id = request["requestId"]
                    .as_str()
                    .ok_or_else(|| protocol("Missing requestId"))?;
                let key = format!("bridge:{}:{id}", connection.fleet.id);
                let path = state.notes_path(&key);
                let active = sessions
                    .iter()
                    .any(|s| s["sessionKey"] == destination && s["state"] == "active");
                if let Some(mut prior) = state::read_optional::<Value>(&path).map_err(local)? {
                    // Notification dedupe must not hide a later retirement while work is pending.
                    if !active && prior["authority"] == authority {
                        committed(
                            &mut connection,
                            json!({"type":"notes.unassign", "requestId":id}),
                        )?;
                        prior["result"] = json!("unassigned");
                        state::save_json(&path, &prior).map_err(local)?;
                    } else {
                        if active {
                            prior["authority"] = json!(authority);
                            state::save_json(&path, &prior).map_err(local)?;
                        }
                        pending_routes = true;
                    }
                    continue;
                }
                let mut disposition =
                    json!({"requestId":id,"destination":destination,"authority":authority});
                let mut unassigned = true;
                if active {
                    let prompt = format!("Surf Ace durable request {id}. Expected exact destination: {destination}. If your current session differs from that destination, leave the request in the queue. Otherwise retrieve with surf-ace notes request {id}; accept before replying.");
                    match tightbeam(&[
                        "wake",
                        "--session",
                        destination,
                        "--key",
                        &key,
                        "--prompt",
                        &prompt,
                    ]) {
                        Ok(response)
                            if response.get("redirectedFrom").is_some_and(|v| !v.is_null())
                                || response.get("redirectedTo").is_some_and(|v| !v.is_null()) =>
                        {
                            let cancellation = match response["wakeId"].as_str() {
                                Some(wake) => match tightbeam(&["cancel-wake", wake]) {
                                    Ok(readback) => readback,
                                    Err(_) => {
                                        json!({"canceled":false,"reason":"cancellation-failed"})
                                    }
                                },
                                None => json!({"canceled":false,"reason":"no-wake-id"}),
                            };
                            let canceled = cancellation["canceled"] == true;
                            disposition["cancellation"] = cancellation;
                            disposition["redirected"] = json!(true);
                            if !canceled {
                                disposition["limitation"] = json!("The redirected hint could not be recalled and may already have been delivered. It is not delivery to the captured conversation.");
                            }
                        }
                        Ok(_) => unassigned = false,
                        Err(error) if error["code"] == "session_retired" => (),
                        Err(error) => return Err(error),
                    }
                }
                if unassigned {
                    committed(
                        &mut connection,
                        json!({"type":"notes.unassign", "requestId":id}),
                    )?;
                }
                pending_routes |= !unassigned;
                disposition["result"] = json!(if unassigned { "unassigned" } else { "notified" });
                state::save_json(&path, &disposition).map_err(local)?;
                if disposition.get("redirected").is_some() {
                    // Preserve cancellation readback and the delivery limitation in structured output.
                    println!(
                        "{}",
                        json!({"v":1,"type":"notes.bridge.disposition","disposition":disposition})
                    );
                }
            }
            Ok(pending_routes)
        })();
        match round {
            Ok(pending_routes) => {
                reconcile_outstanding = pending_routes;
                reconcile_at = Instant::now() + BRIDGE_RECONCILE_INTERVAL;
                bridge_delay = 250;
            }
            Err(error) if error["code"] == "bridge_failed" || interrupted(&error) => {
                thread::sleep(Duration::from_millis(
                    (Uuid::new_v4().as_u128() % u128::from(bridge_delay + 1)) as u64,
                ));
                bridge_delay = (bridge_delay * 2).min(30_000);
                reconcile_outstanding = true;
                reconcile_at = Instant::now();
            }
            Err(error) => return Err(error),
        }
    }
}
