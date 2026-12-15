mod annotations;
mod command;
mod help;
mod state;
mod wire;

use command::{Action, Command, Options};
use serde_json::{json, Value};
use state::{Request, State};
use std::{env, process::ExitCode};
use uuid::Uuid;
use wire::{expect_type, failure, local, protocol, Blob, Connection, Result};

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

fn as_request_error(request: &Request, error: Value) -> Value {
    match error["code"].as_str() {
        Some("service_unavailable" | "protocol_error" | "transfer_interrupted") => json!({
            "v":1,"type":"result","state":"unknown","controllerId":request.controller_id,
            "requestId":request.id,"message":error["message"],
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
                return finish_receipt(connection, request, terminal);
            }
        }
        receipt(connection, request, &exchange)
    })();
    outcome.map_err(|error| as_request_error(request, error))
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
    if action.needs_snapshot() {
        let snapshot = observe(connection, &request, "inspect", json!({}))?;
        action.set_snapshot(&request.target, &snapshot)?;
    }
    if let Some(source) = action.source {
        let blob = state
            .spool(request.id, &source.path, source.media_type)
            .map_err(local)?;
        action.args["file"] = json!(blob);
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
