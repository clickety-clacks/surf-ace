mod state;
mod wire;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use state::{Request, State, Target};
use std::{env, fs, io, path::PathBuf, process::ExitCode};
use uuid::Uuid;
use wire::{failure, require_type, Connection};

const HELP: &str = "Surf Ace outbound display demonstration

Usage:
  surf-ace list
  surf-ace show ADDRESS URL
  surf-ace show ADDRESS --pdf FILE
  surf-ace split ADDRESS
  surf-ace open ADDRESS
  surf-ace close ADDRESS
  surf-ace inspect ADDRESS
  surf-ace capture ADDRESS --out FILE
  surf-ace status REQUEST_ID

ADDRESS is a pane number (114) or full label (bg114).
SURF_ACE_DEMO_URL supplies a fleet WebSocket URL. If the hinted or saved
location cannot connect to the saved fleet, the CLI browses Bonjour for one
discovery round. To join a different fleet, select a fresh state directory.
SURF_ACE_DEMO_STATE selects the directory for controller identity and requests.
Without it, the platform's local data directory is used for surf-ace-demo.

Commands print one JSON object. Capture writes PNG bytes to FILE and reports its
entry and dimensions. If capture is pending, status uses the original FILE.
A pending, committed or loaded result can be checked with status. After an
unknown outcome, use status with requestId to ask the original display.
Status never sends the original action again. Reuse the same state directory.
";

enum Command {
    List,
    Status(Uuid),
    Invoke { address: String, action: Action },
}

enum Action {
    Url(String),
    Pdf(PathBuf),
    Split,
    Open,
    Close,
    Inspect,
    Capture(PathBuf),
}

impl Action {
    fn prepare(self) -> Result<(&'static str, Value, Option<PathBuf>), Value> {
        Ok(match self {
            Self::Url(url) => ("show", json!({"kind": "url", "url": url}), None),
            Self::Pdf(file) => {
                let bytes = fs::read(&file).map_err(|error| {
                    failure("pdf_read_failed", format!("{}: {error}", file.display()))
                })?;
                (
                    "show",
                    json!({"kind": "pdf", "data": STANDARD.encode(bytes)}),
                    None,
                )
            }
            Self::Split => ("split", json!({}), None),
            Self::Open => ("open", json!({}), None),
            Self::Close => ("close", json!({}), None),
            Self::Inspect => ("inspect", json!({}), None),
            Self::Capture(file) => (
                "capture",
                json!({}),
                Some(std::path::absolute(file).map_err(state_error)?),
            ),
        })
    }
}

fn parse(args: &[String]) -> Result<Command, Value> {
    let strings = args.iter().map(String::as_str).collect::<Vec<_>>();
    let (address, action) = match strings.as_slice() {
        ["list"] => return Ok(Command::List),
        ["status", id] => {
            return Uuid::parse_str(id).map(Command::Status).map_err(|_| {
                failure(
                    "invalid_request_id",
                    "Use the requestId returned by the CLI",
                )
            });
        }
        ["show", address, "--pdf", file] => (address, Action::Pdf(file.into())),
        ["show", address, url] if !url.starts_with('-') => (address, Action::Url(url.to_string())),
        ["split", address] => (address, Action::Split),
        ["open", address] => (address, Action::Open),
        ["close", address] => (address, Action::Close),
        ["inspect", address] => (address, Action::Inspect),
        ["capture", address, "--out", file] => (address, Action::Capture(file.into())),
        _ => return Err(failure("usage", "Run surf-ace --help for command syntax")),
    };
    let address = address.to_ascii_lowercase();
    address_parts(&address)?;
    Ok(Command::Invoke { address, action })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Directory {
    fleet_id: String,
    windows: Vec<Window>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    installation_id: String,
    window_id: String,
    window_label: String,
    window_generation: u64,
    panes: Vec<Pane>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pane {
    pane_id: String,
    pane_label: u64,
    pane_generation: u64,
}

fn address_parts(address: &str) -> Result<(&str, u64), Value> {
    let label_bytes = address.bytes().take_while(u8::is_ascii_lowercase).count();
    let (window, number) = address.split_at(label_bytes);
    number
        .parse::<u64>()
        .ok()
        .filter(|number| {
            *number > 0
                && address[label_bytes..]
                    .bytes()
                    .all(|byte| byte.is_ascii_digit())
        })
        .map(|number| (window, number))
        .ok_or_else(|| {
            failure(
                "invalid_address",
                "Use a pane number or full label such as bg114",
            )
        })
}

fn resolve(directory: Value, address: &str) -> Result<Target, Value> {
    let (label, number) = address_parts(address)?;
    let directory: Directory = serde_json::from_value(directory)
        .map_err(|error| failure("protocol_error", error.to_string()))?;
    for window in directory.windows {
        if !label.is_empty() && window.window_label != label {
            continue;
        }
        if let Some(pane) = window
            .panes
            .into_iter()
            .find(|pane| pane.pane_label == number)
        {
            return Ok(Target {
                fleet_id: directory.fleet_id,
                installation_id: window.installation_id,
                window_id: window.window_id,
                window_generation: window.window_generation,
                pane_id: pane.pane_id,
                pane_generation: pane.pane_generation,
            });
        }
    }
    Err(failure(
        "address_not_found",
        format!("No confirmed pane at {address}"),
    ))
}

fn list(connection: &mut Connection) -> Result<Value, Value> {
    let response = connection
        .exchange(json!({"type": "list"}))
        .map_err(|error| failure("service_unavailable", error))?;
    require_type(&response, "directory")?;
    if response["fleetId"] != connection.fleet.id {
        return Err(failure(
            "fleet_mismatch",
            "Directory fleet differs from the connected fleet",
        ));
    }
    Ok(response)
}

fn state_error(error: io::Error) -> Value {
    failure("local_state_error", error.to_string())
}

fn run(command: Command) -> Result<Value, Value> {
    let state = State::open().map_err(state_error)?;
    if let Command::Status(id) = command {
        let request = state.request(id).map_err(state_error)?.ok_or_else(|| {
            failure(
                "request_not_found",
                "No such request in this CLI state directory",
            )
        })?;
        return status(&state, &request).map_err(|mut error| {
            error["requestId"] = json!(request.request_id);
            error
        });
    }

    let controller = state.controller().map_err(state_error)?;
    let fleet = state.fleet().map_err(state_error)?;
    let saved = fleet
        .iter()
        .map(|fleet| fleet.url.as_str())
        .collect::<Vec<_>>();
    let mut connection = wire::locate(
        &controller,
        fleet.as_ref().map(|fleet| fleet.id.as_str()),
        &saved,
    )?;
    if !state
        .remember_fleet(&connection.fleet)
        .map_err(state_error)?
    {
        return Err(failure(
            "fleet_mismatch",
            "This state directory is bound to another fleet",
        ));
    }
    match command {
        Command::List => list(&mut connection),
        Command::Invoke { address, action } => {
            let (action, args, capture_path) = action.prepare()?;
            let target = resolve(list(&mut connection)?, &address)?;
            let request = Request {
                target,
                controller_id: controller,
                request_id: Uuid::new_v4().to_string(),
                service_url: connection.fleet.url.clone(),
                capture_path,
            };
            state.save_request(&request).map_err(state_error)?;
            let message = json!({
                "type": "invoke", "target": request.target, "controllerId": request.controller_id,
                "requestId": request.request_id, "action": action, "args": args,
            });
            finish(&mut connection, &request, message)
        }
        Command::Status(_) => unreachable!("status handled before directory access"),
    }
}

fn status(state: &State, request: &Request) -> Result<Value, Value> {
    let saved = state.fleet().map_err(state_error)?;
    let mut urls = saved
        .iter()
        .filter(|fleet| fleet.id == request.target.fleet_id)
        .map(|fleet| fleet.url.as_str())
        .collect::<Vec<_>>();
    urls.push(&request.service_url);
    let mut connection = wire::locate(
        &request.controller_id,
        Some(&request.target.fleet_id),
        &urls,
    )?;
    let message = json!({
        "type": "status", "target": request.target, "controllerId": request.controller_id,
        "requestId": request.request_id,
    });
    finish(&mut connection, request, message)
}

fn finish(connection: &mut Connection, request: &Request, message: Value) -> Result<Value, Value> {
    let unknown = |reason: String| {
        json!({
            "v": 1, "type": "result", "state": "unknown",
            "controllerId": request.controller_id, "requestId": request.request_id,
            "message": reason,
        })
    };
    let mut response = connection.exchange(message).map_err(unknown)?;
    if response["type"] == "error" {
        response["requestId"] = json!(request.request_id);
        return Err(response);
    }
    if response["type"] != "result"
        || response["requestId"] != request.request_id
        || response["controllerId"] != request.controller_id
        || response["state"].as_str().is_none()
    {
        return Err(unknown("No matching display receipt".into()));
    }
    if let (Some(path), Some(png)) = (&request.capture_path, response.get("png")) {
        let write = png
            .as_str()
            .ok_or_else(|| "Expected base64 PNG".to_owned())
            .and_then(|png| STANDARD.decode(png).map_err(|error| error.to_string()))
            .and_then(|bytes| state::save_capture(path, &bytes).map_err(|error| error.to_string()));
        if let Err(error) = write {
            let mut failure = failure(
                "capture_write_failed",
                format!("{}: {error}", path.display()),
            );
            failure["requestId"] = json!(request.request_id);
            failure["state"] = response["state"].clone();
            return Err(failure);
        }
        response
            .as_object_mut()
            .expect("result is an object")
            .remove("png");
        response["out"] = json!(path);
    }
    Ok(response)
}

fn main() -> ExitCode {
    let args = env::args().skip(1).collect::<Vec<_>>();
    if matches!(
        args.first().map(String::as_str),
        Some("--help" | "-h" | "help")
    ) {
        print!("{HELP}");
        return ExitCode::SUCCESS;
    }
    let (response, code) = match parse(&args).and_then(run) {
        Ok(response) => {
            let code = match response["state"].as_str() {
                Some("unknown" | "failed" | "superseded" | "not_committed") => ExitCode::FAILURE,
                _ => ExitCode::SUCCESS,
            };
            (response, code)
        }
        Err(error) => (error, ExitCode::FAILURE),
    };
    println!("{response}");
    code
}
