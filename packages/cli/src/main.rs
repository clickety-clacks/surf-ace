mod annotations;
mod command;
mod help;
mod notes;
mod state;
mod wire;

use command::{Action, Command, Options};
use serde_json::{json, Value};
use state::{Request, State};
use std::{collections::HashMap, env, process::ExitCode};
use uuid::Uuid;
use wire::{
    browser_control_enabled, expect_type, failure, local, protocol, Blob, Connection, Result,
};

fn directory(connection: &mut Connection) -> Result<Value> {
    let value = expect_type(connection.exchange(json!({"type":"list"}))?, "directory")?;
    if value["fleetId"] != connection.fleet.id {
        return Err(failure(
            "fleet_mismatch",
            "Directory does not belong to the selected fleet",
        ));
    }
    Ok(value)
}

fn request_message(request: &Request, action: Option<&Value>) -> Value {
    let mut data = json!({
        "type": if action.is_some() { "invoke" } else { "status" },
        "controllerId":request.controller_id,"requestId":request.id,"target":request.target,
    });
    if let Some(args) = action {
        data["action"] = json!(request.action);
        data["args"] = args.clone();
    }
    data
}

fn receipt(connection: &mut Connection, request: &Request, exchange: &str) -> Result<Value> {
    let result = connection.reply(exchange)?;
    finish_receipt(connection, request, result)
}

fn finish_receipt(connection: &mut Connection, request: &Request, result: Value) -> Result<Value> {
    let mut result = expect_type(result, "result")?;
    if result["controllerId"] != request.controller_id
        || result["requestId"] != request.id.to_string()
        || result["state"].as_str().is_none()
    {
        return Err(protocol("No matching command receipt"));
    }
    if let Some(path) = &request.capture_path {
        if let Some(descriptor) = result.get("png") {
            if result["state"] != "displayed"
                || result.get("entryId").is_none()
                || result.get("entryId") != request.args.get("entryId")
                || result["presentationRevision"].as_u64().unwrap_or(0) == 0
            {
                return Err(protocol(
                    "Capture receipt does not identify the requested completed presentation",
                ));
            }
            let blob = Blob::read(descriptor)?;
            let geometry = result["width"]
                .as_u64()
                .zip(result["height"].as_u64())
                .ok_or_else(|| protocol("Capture omitted PNG dimensions"))?;
            connection.download(&blob, path, Some(geometry))?;
            result["out"] = json!(path);
        } else if result["state"] == "displayed" {
            return Err(protocol("Displayed capture omitted its PNG transfer"));
        }
    }
    Ok(result)
}

fn as_request_error(state: &State, request: &Request, error: Value) -> Value {
    match error["code"].as_str() {
        Some("service_unavailable" | "protocol_error" | "transfer_interrupted") => json!({
            "v":1,"type":"result","state":"unknown","controllerId":request.controller_id,
            "requestId":request.id,"message":format!(
                "{}. The outcome is unknown. Check it with: surf-ace {}status {}",
                error["message"].as_str().unwrap_or("The connection was lost"), state.option(), request.id),
        }),
        _ => {
            let mut error = error;
            if error["type"] == "transfer.abort" {
                error["type"] = json!("error");
            }
            error["requestId"] = json!(request.id);
            error
        }
    }
}

fn is_browser_act(action: &str) -> bool {
    action.starts_with("browser.") && action != "browser.snapshot"
}

fn browser_expect(view: &Value) -> Result<Value> {
    let field = |name: &str| {
        view[name]
            .as_str()
            .filter(|value| !value.is_empty())
            .ok_or_else(|| protocol(format!("Saved browser view omitted {name}")))
    };
    Ok(json!({
        "browserEpoch": field("browserEpoch")?,
        "entryId": field("entryId")?,
        "documentId": field("documentId")?,
    }))
}

fn should_save_browser_view(action: &str, result: &Value) -> bool {
    if !browser_control_enabled() {
        return false;
    }
    match result["state"].as_str() {
        Some("committed") => action == "browser.snapshot",
        Some("displayed") => action == "capture",
        Some("dispatched") => is_browser_act(action),
        _ => false,
    }
}

fn render_outline(browser: &Value) -> String {
    let mut frame_by_owner: HashMap<&str, &Value> = HashMap::new();
    if let Some(frames) = browser["frames"].as_array() {
        for frame in frames {
            if let Some(owner) = frame["owner"].as_str() {
                frame_by_owner.insert(owner, frame);
            }
        }
    }
    let mut lines = Vec::new();
    if let Some(nodes) = browser["nodes"].as_array() {
        for node in nodes {
            render_node(node, 0, &frame_by_owner, &mut lines);
        }
    }
    lines.join("\n")
}

fn render_node(
    node: &Value,
    depth: usize,
    frame_by_owner: &HashMap<&str, &Value>,
    lines: &mut Vec<String>,
) {
    let mut line = String::new();
    for _ in 0..depth {
        line.push_str("  ");
    }
    line.push_str("- ");
    line.push_str(node["role"].as_str().unwrap_or("unknown"));
    if let Some(name) = node["name"].as_str().filter(|value| !value.is_empty()) {
        if let Ok(quoted) = serde_json::to_string(name) {
            line.push(' ');
            line.push_str(&quoted);
        }
    }
    let reference = node["ref"].as_str().filter(|value| !value.is_empty());
    if let Some(reference) = reference {
        line.push_str(" [");
        line.push_str(reference);
        line.push(']');
    }
    if let Some(level) = node["level"].as_u64() {
        line.push_str(&format!(" level={level}"));
    }
    if let Some(value) = node["value"].as_str() {
        if let Ok(quoted) = serde_json::to_string(value) {
            line.push_str(" value=");
            line.push_str(&quoted);
        }
    }
    if let Some(frame) = reference.and_then(|owner| frame_by_owner.get(owner).copied()) {
        if let Some(frame_id) = frame["frame"].as_str().filter(|value| !value.is_empty()) {
            line.push_str(" frame=");
            line.push_str(frame_id);
        }
        if let Some(url) = frame["url"].as_str().filter(|value| !value.is_empty()) {
            line.push(' ');
            line.push_str(url);
        }
    }
    if let Some(states) = node["states"].as_array() {
        let names = states.iter().filter_map(Value::as_str).collect::<Vec<_>>();
        if !names.is_empty() {
            line.push_str(" (");
            line.push_str(&names.join(", "));
            line.push(')');
        }
    }
    lines.push(line);
    if let Some(children) = node["children"].as_array() {
        for child in children {
            render_node(child, depth + 1, frame_by_owner, lines);
        }
    }
}

fn finalize_browser_result(state: &State, request: &Request, mut result: Value) -> Result<Value> {
    if should_save_browser_view(&request.action, &result) {
        if let Some(view) = result
            .get("browser")
            .and_then(|browser| browser.get("view"))
            .filter(|view| view.is_object())
        {
            state
                .save_browser_view(&request.target, view)
                .map_err(local)?;
        }
    }
    if browser_control_enabled()
        && request.action == "browser.snapshot"
        && result["state"] == "committed"
    {
        if let Some(outline) = result.get("browser").map(render_outline) {
            result["outline"] = json!(outline);
        }
    }
    Ok(result)
}

fn dispatch(
    connection: &mut Connection,
    state: &State,
    request: &Request,
    status_only: bool,
) -> Result<Value> {
    let outcome = (|| {
        let mut args = request.args.clone();
        let upload = match args.get("file") {
            Some(value) if !status_only => {
                let mut blob = Blob::read(value)?;
                // Transfer IDs are hop-local. Keep the bytes and their identity
                // while allocating a different transport ID for an exact replay.
                blob.transfer_id = Uuid::new_v4();
                args["file"] = json!(blob);
                Some(blob)
            }
            _ => None,
        };
        let exchange =
            connection.send_request(request_message(request, (!status_only).then_some(&args)))?;
        if let Some(blob) = upload {
            if let Some(terminal) =
                connection.upload(&exchange, request, &blob, &state.spool_path(request.id))?
            {
                let result = finish_receipt(connection, request, terminal)?;
                return finalize_browser_result(state, request, result);
            }
        }
        let result = receipt(connection, request, &exchange)?;
        finalize_browser_result(state, request, result)
    })();
    outcome.map_err(|error| as_request_error(state, request, error))
}

fn observe(
    connection: &mut Connection,
    request: &Request,
    action: &str,
    args: Value,
) -> Result<Value> {
    let observation = Request {
        target: request.target.clone(),
        controller_id: request.controller_id.clone(),
        id: Uuid::new_v4(),
        service_url: request.service_url.clone(),
        action: action.into(),
        args,
        capture_path: None,
    };
    let exchange =
        connection.send_request(request_message(&observation, Some(&observation.args)))?;
    let observed = receipt(connection, &observation, &exchange)?;
    if observed["state"] == "failed" {
        let mut error = failure(
            observed["code"].as_str().unwrap_or("observation_failed"),
            &observed["message"],
        );
        if let Some(details) = observed.get("details") {
            error["details"] = details.clone();
        }
        return Err(error);
    }
    Ok(observed)
}

fn prep_native(connection: &mut Connection, request: &mut Request) -> Result<()> {
    if request.action == "target.register" {
        let observed = observe(connection, request, "native.status", json!({}))?;
        request.args["expectedTargetEpoch"] =
            observed.get("targetEpoch").cloned().unwrap_or(Value::Null);
        request.args["registrationState"] = json!("before_attach");
    } else {
        let target = request.args["targetId"].clone();
        let observed = observe(
            connection,
            request,
            "native.status",
            json!({"targetId":target}),
        )?;
        let epoch = observed["targetEpoch"]
            .as_u64()
            .filter(|_| observed["targetId"] == target)
            .ok_or_else(|| {
                failure(
                    "target_not_found",
                    "No registered target with that ID on the selected pane",
                )
            })?;
        request.args["targetEpoch"] = json!(epoch);
        request.args["restoreReason"] = json!("initial_apply");
    }
    Ok(())
}

fn run_pane(
    state: &State,
    connection: &mut Connection,
    controller: &str,
    address: &str,
    mut action: Action,
) -> Result<Value> {
    let target = command::resolve(&directory(connection)?, address)?;
    let mut request = Request {
        target,
        controller_id: controller.into(),
        id: Uuid::new_v4(),
        service_url: connection.fleet.url.clone(),
        action: action.name.into(),
        args: json!({}),
        capture_path: action.capture.take(),
    };
    if action.is_browser_act() {
        let Some(view) = state.browser_view(&request.target).map_err(local)? else {
            return Err(failure(
                "no_view",
                "No observed browser view for this pane; run snapshot or capture first",
            ));
        };
        action.args["expect"] = browser_expect(&view)?;
        if let Some(direction) = action.scroll_default.take() {
            action.args["delta"] = direction.default_delta(&view)?;
        }
    }
    if action.needs_snapshot() {
        let snapshot = observe(connection, &request, "inspect", json!({}))?;
        action.set_snapshot(&request.target, &snapshot)?;
    }
    if let Some(source) = action.source {
        let blob = state
            .spool(request.id, &source.path, source.media_type)
            .map_err(local)?;
        action.args["file"] = json!(blob);
        // DESIGN.md surf_ace_push sourcePath: the display's Reload re-reads this file.
        let source_path = std::path::absolute(&source.path).map_err(local)?;
        action.args["sourcePath"] = json!(source_path.to_string_lossy());
    }
    request.args = action.args;
    if matches!(request.action.as_str(), "target.register" | "target.apply") {
        prep_native(connection, &mut request)?;
    }
    state.save_request(&request).map_err(local)?;
    dispatch(connection, state, &request, false)
}

fn recover(state: &State, hint: Option<&str>, id: Uuid, retry: bool) -> Result<Value> {
    let request = state.request(id).map_err(local)?.ok_or_else(|| {
        failure(
            "request_not_found",
            "No such request in this state directory",
        )
    })?;
    let result = (|| {
        let selected = state.fleet().map_err(local)?;
        let Some(fleet) = selected.filter(|fleet| fleet.id == request.target.fleet_id) else {
            return Err(failure(
                "fleet_mismatch",
                "Select the original fleet to recover this request",
            ));
        };
        let mut connection = wire::locate(
            hint,
            &request.controller_id,
            Some(&request.target.fleet_id),
            &[&fleet.url, &request.service_url],
        )?;
        let result = dispatch(&mut connection, state, &request, true)?;
        if browser_control_enabled() {
            if let Some(expected_epoch) = request
                .args
                .get("expect")
                .and_then(|expect| expect.get("browserEpoch"))
                .and_then(Value::as_str)
            {
                if result["state"] == "not_committed" {
                    let actual_epoch = result
                        .get("details")
                        .and_then(|details| details.get("browserEpoch"))
                        .and_then(Value::as_str);
                    if actual_epoch != Some(expected_epoch) {
                        return Ok(json!({
                            "v": 1,
                            "type": "result",
                            "state": "unknown",
                            "code": "display_restarted",
                            "controllerId": request.controller_id,
                            "requestId": request.id,
                            "message": "The display restarted before this browser action could be confirmed",
                        }));
                    }
                }
            }
        }
        if retry && result["state"] == "not_committed" {
            return dispatch(&mut connection, state, &request, false);
        }
        Ok(result)
    })();
    result.map_err(|mut error: Value| {
        error["requestId"] = json!(id);
        error
    })
}

fn run(options: Options, command: Command) -> Result<Option<Value>> {
    if let Command::Help(words) = command {
        return help::document(&words).map(Some);
    }
    let state = State::open(options.root).map_err(local)?;
    if let Command::Status(id, retry) = command {
        return recover(&state, options.service.as_deref(), id, retry).map(Some);
    }
    if let Command::Requests = command {
        let requests = state
            .request_ids()
            .map_err(local)?
            .into_iter()
            .filter_map(|id| Uuid::parse_str(&id).ok())
            .map(|id| state.request(id).map_err(local))
            .collect::<Result<Vec<_>>>()?;
        return Ok(Some(
            json!({"v":1,"type":"requests","requests":requests.iter().flatten()
                    .map(Request::summary).collect::<Vec<_>>()}),
        ));
    }
    if matches!(&command, Command::Notes(words) if words.get(1).map(String::as_str) == Some("pending"))
    {
        return notes::pending(&state).map(Some);
    }
    let controller = state.controller().map_err(local)?;
    if let Command::Switch { url, expect } = command {
        let connection = Connection::probe(&wire::service_url(&url)?, &controller)?;
        if connection.fleet.id != expect {
            let mut error = failure(
                "fleet_mismatch",
                "The destination does not match the expected fleet",
            );
            error["details"] = json!({"fleetId":connection.fleet.id});
            return Err(error);
        }
        let url = connection.fleet.url.clone();
        drop(connection);
        let joined = Connection::join(&url, &controller, Some(&expect))?;
        if joined.fleet.id != expect {
            return Err(failure(
                "fleet_mismatch",
                "The destination changed after its identity was checked",
            ));
        }
        state.switch_fleet(&joined.fleet).map_err(local)?;
        return Ok(Some(
            json!({"v":1,"type":"fleet.binding","fleetId":joined.fleet.id,"url":joined.fleet.url}),
        ));
    }
    let fleet = state.fleet().map_err(local)?;
    let urls = fleet
        .iter()
        .map(|fleet| fleet.url.as_str())
        .collect::<Vec<_>>();
    let hint = options.service.as_deref();
    let mut connection = wire::locate(
        hint,
        &controller,
        fleet.as_ref().map(|fleet| fleet.id.as_str()),
        &urls,
    )?;
    if !state.remember_fleet(&connection.fleet).map_err(local)? {
        return Err(failure(
            "fleet_mismatch",
            "This state directory is bound to another fleet",
        ));
    }
    match command {
        Command::List => directory(&mut connection).map(Some),
        Command::Pane { address, action } => {
            run_pane(&state, &mut connection, &controller, &address, action).map(Some)
        }
        Command::Notes(words) => notes::run(&state, connection, &controller, hint, &words),
        Command::Journal(words) => annotations::run(&state, connection, &controller, hint, &words),
        _ => unreachable!("local and recovery commands are handled before discovery"),
    }
}

fn main() -> ExitCode {
    let arguments = env::args().skip(1).collect::<Vec<_>>();
    match command::parse(&arguments).and_then(|(options, command)| run(options, command)) {
        Ok(Some(result)) => {
            println!("{result}");
            match result["state"].as_str() {
                Some("failed" | "superseded" | "not_committed" | "unknown") => ExitCode::FAILURE,
                _ => ExitCode::SUCCESS,
            }
        }
        Ok(None) => ExitCode::SUCCESS,
        Err(error) => {
            println!("{error}");
            ExitCode::FAILURE
        }
    }
}
