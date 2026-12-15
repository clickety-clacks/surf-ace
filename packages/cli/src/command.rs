use crate::{
    state::Target,
    wire::{failure, protocol, Result},
};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};
use uuid::Uuid;

#[derive(Default)]
pub struct Options {
    pub root: Option<PathBuf>,
    pub service: Option<String>,
}

pub enum Command {
    Help(Vec<String>),
    List,
    Requests,
    Switch { url: String, expect: String },
    Status(Uuid, bool),
    Pane { address: String, action: Action },
    Journal(Vec<String>),
}

pub struct Source {
    pub path: PathBuf,
    pub media_type: &'static str,
}

pub struct Action {
    pub name: &'static str,
    pub args: Value,
    pub source: Option<Source>,
    pub capture: Option<PathBuf>,
}

fn usage(message: impl ToString) -> Value {
    failure("usage", message)
}

pub fn parse(args: &[String]) -> Result<(Options, Command)> {
    let mut opts = Options::default();
    let mut tail = args;
    while let [flag, value, rest @ ..] = tail {
        match flag.as_str() {
            "--state-root" => opts.root = Some(value.into()),
            "--service" => opts.service = Some(value.clone()),
            _ => break,
        }
        tail = rest;
    }
    let words = tail.iter().map(String::as_str).collect::<Vec<_>>();
    let command = match words.as_slice() {
        [] => return Err(usage("Run surf-ace --help for command syntax")),
        ["--help" | "-h"] => Command::Help(Vec::new()),
        ["help" | "schema", ..] => Command::Help(tail.to_vec()),
        ["list"] => Command::List,
        ["requests"] => Command::Requests,
        ["fleet", "switch", "--to", url, "--expect-fleet", expect] => Command::Switch {
            url: (*url).into(),
            expect: (*expect).into(),
        },
        [state @ ("status" | "retry"), id] => Command::Status(
            Uuid::parse_str(id).map_err(|_| usage("Use the requestId printed by the CLI"))?,
            *state == "retry",
        ),
        ["annotations", "watch" | "resume" | "ack" | "retire", ..] => {
            Command::Journal(tail.to_vec())
        }
        ["annotations", "remove", address, frame, strokes @ ..] if !strokes.is_empty() => pane(
            address,
            "annotations.remove",
            json!({"frameId":frame,"strokeIds":strokes}),
        ),
        ["native", sub, address, rest @ ..] => native(sub, address, rest)?,
        ["show", address, flag, value] => match *flag {
            "--terminal" => pane(address, "show", json!({"kind":"terminal","url":value})),
            flag => {
                let kind = flag
                    .strip_prefix("--")
                    .ok_or_else(|| usage("Expected an authored content flag"))?;
                let path = PathBuf::from(value);
                let source = Source {
                    media_type: media_type(kind, &path)?,
                    path,
                };
                Command::Pane {
                    address: (*address).into(),
                    action: Action {
                        name: "show",
                        args: json!({"kind":kind}),
                        source: Some(source),
                        capture: None,
                    },
                }
            }
        },
        ["show", address, url] if !url.starts_with('-') => {
            pane(address, "show", json!({"kind":"url","url":url}))
        }
        ["open", addr] => pane(addr, "open", json!({})),
        ["split", addr, rest @ ..] => {
            let mut direction = "horizontal";
            let mut count = 2u64;
            let mut pairs = rest.chunks_exact(2);
            for pair in &mut pairs {
                match pair {
                    ["--direction", value @ ("horizontal" | "vertical")] => direction = value,
                    ["--count", value] => {
                        count = value
                            .parse()
                            .ok()
                            .filter(|n| *n >= 2)
                            .ok_or_else(|| usage("Split count includes the existing pane"))?
                    }
                    _ => {
                        return Err(usage(
                            "Use split ADDRESS [--direction horizontal|vertical] [--count N]",
                        ))
                    }
                }
            }
            if !pairs.remainder().is_empty() {
                return Err(usage("Missing split option value"));
            }
            pane(addr, "split", json!({"direction":direction,"count":count}))
        }
        ["resize", addr, "--weights", values] => {
            let weights = values
                .split(',')
                .map(|value| {
                    value
                        .parse::<f64>()
                        .ok()
                        .filter(|value| value.is_finite() && *value > 0.0)
                        .ok_or_else(|| usage("Use positive, comma-separated weights"))
                })
                .collect::<Result<Vec<_>>>()?;
            pane(addr, "resize", json!({"weights":weights}))
        }
        ["rename", addr, "--clear"] => pane(addr, "rename", json!({"name":null})),
        ["rename", addr, name] => pane(addr, "rename", json!({"name":name})),
        ["close", addr] => pane(addr, "close", json!({"scope":"pane"})),
        ["close", addr, "--window"] => pane(addr, "close", json!({"scope":"window"})),
        ["inspect", addr] => pane(addr, "inspect", json!({})),
        ["history", addr] => pane(addr, "history", json!({})),
        ["history", addr, direction @ ("back" | "forward")] => {
            pane(addr, "history.move", json!({"direction":direction}))
        }
        ["clear", addr] => pane(addr, "clear", json!({})),
        ["read", addr] => pane(addr, "read", json!({})),
        ["capture", addr, "--out", file, rest @ ..]
            if rest.is_empty() || *rest == ["--include-drawings"] =>
        {
            Command::Pane {
                address: (*addr).into(),
                action: Action {
                    name: "capture",
                    args: json!({"includeDrawings":!rest.is_empty()}),
                    source: None,
                    capture: Some(std::path::absolute(file).map_err(crate::wire::local)?),
                },
            }
        }
        _ => return Err(usage("Run surf-ace --help for command syntax")),
    };
    Ok((opts, command))
}

fn pane(address: &str, name: &'static str, args: Value) -> Command {
    Command::Pane {
        address: address.into(),
        action: Action {
            name,
            args,
            source: None,
            capture: None,
        },
    }
}

fn media_type(kind: &str, path: &std::path::Path) -> Result<&'static str> {
    Ok(match kind {
        "html" => "text/html",
        "markdown" => "text/markdown",
        "pdf" => "application/pdf",
        "canvas" => "application/json",
        "image" | "video" => match path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("gif") => "image/gif",
            Some("webp") => "image/webp",
            Some("avif") => "image/avif",
            Some("bmp") => "image/bmp",
            Some("ico") => "image/x-icon",
            Some("svg") => "image/svg+xml",
            Some("mp4" | "m4v") => "video/mp4",
            Some("webm") => "video/webm",
            Some("ogv") => "video/ogg",
            Some("mov") => "video/quicktime",
            _ => "application/octet-stream",
        },
        _ => return Err(usage("Unknown authored content kind")),
    })
}

fn native(sub: &str, address: &str, rest: &[&str]) -> Result<Command> {
    Ok(match (sub, rest) {
        ("list", []) => pane(address, "native.list", json!({})),
        ("status", []) => pane(address, "native.status", json!({})),
        ("register", ["--spec", file]) => {
            let spec: Value = serde_json::from_slice(
                &fs::read(file).map_err(|err| failure("native_spec_read_failed", err))?,
            )
            .map_err(usage)?;
            pane(address, "target.register", json!({"spec":spec}))
        }
        ("apply", [target]) => pane(address, "target.apply", json!({"targetId":target})),
        ("launch", _) => {
            let mut app = None;
            let mut confirmed = false;
            let mut mode = "new_instance";
            let mut cwd = None;
            let mut env = serde_json::Map::new();
            let mut positional = &[][..];
            let mut words = rest;
            loop {
                words = match words {
                    [] => break,
                    ["--", args @ ..] => {
                        positional = args;
                        break;
                    }
                    ["--confirm", rest @ ..] => {
                        confirmed = true;
                        rest
                    }
                    ["--attach", rest @ ..] => {
                        mode = "attach_or_launch";
                        rest
                    }
                    ["--app", id, rest @ ..] => {
                        app = Some(*id);
                        rest
                    }
                    ["--cwd", dir, rest @ ..] => {
                        cwd = Some(*dir);
                        rest
                    }
                    ["--env", field, rest @ ..] => {
                        let (key, value) = field
                            .split_once('=')
                            .ok_or_else(|| usage("--env requires KEY=VALUE"))?;
                        env.insert(key.to_owned(), json!(value));
                        rest
                    }
                    _ => {
                        return Err(usage(
                            "Use native launch ADDRESS --app APP --confirm [-- ARGS...]",
                        ))
                    }
                }
            }
            let app = app
                .filter(|_| confirmed)
                .ok_or_else(|| usage("Native launch requires --app APP and --confirm"))?;
            let mut args =
                json!({"appId":app,"args":positional,"launchMode":mode,"confirmed":true});
            if let Some(directory) = cwd {
                args["cwd"] = json!(directory);
            }
            if !env.is_empty() {
                args["env"] = json!(env);
            }
            pane(address, "native.launch", args)
        }
        _ => return Err(usage("Run surf-ace help native for command syntax")),
    })
}

pub fn resolve(directory: &Value, address: &str) -> Result<Target> {
    let address = address.to_ascii_lowercase();
    let prefix = address.bytes().take_while(u8::is_ascii_lowercase).count();
    let (label, number) = address.split_at(prefix);
    let number = number
        .parse::<u64>()
        .ok()
        .filter(|number| *number > 0 && address[prefix..].bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| usage("Use a pane number or full address such as bg114"))?;
    let windows = directory["windows"]
        .as_array()
        .ok_or_else(|| protocol("Directory omitted windows"))?;
    for window in windows {
        if !label.is_empty() && window["windowLabel"] != label {
            continue;
        }
        let panes = window["panes"]
            .as_array()
            .ok_or_else(|| protocol("Window omitted panes"))?;
        if let Some(pane) = panes.iter().find(|pane| pane["paneLabel"] == number) {
            return serde_json::from_value(json!({
                "fleetId":directory["fleetId"],"installationId":window["installationId"],
                "windowId":window["windowId"],"windowGeneration":window["windowGeneration"],
                "paneId":pane["paneId"],"paneGeneration":pane["paneGeneration"],
            }))
            .map_err(protocol);
        }
    }
    Err(failure(
        "address_not_found",
        format!("No confirmed pane at {address}"),
    ))
}

impl Action {
    pub fn needs_snapshot(&self) -> bool {
        matches!(
            self.name,
            "capture" | "open" | "split" | "resize" | "rename" | "close" | "clear" | "history.move"
        )
    }

    pub fn set_snapshot(&mut self, target: &Target, snapshot: &Value) -> Result<()> {
        let revision = |name: &str| {
            snapshot[name]
                .as_u64()
                .filter(|v| *v > 0)
                .ok_or_else(|| protocol(format!("Inspection omitted {name}")))
        };
        if matches!(self.name, "open" | "close") {
            self.args["expectedInventoryRevision"] = json!(revision("inventoryRevision")?);
        }
        if matches!(self.name, "split" | "resize" | "close" | "rename") {
            self.args["expectedTopologyRevision"] = json!(revision("topologyRevision")?);
        }
        if matches!(self.name, "clear" | "history.move") {
            self.args["expectedContentRevision"] = json!(revision("contentRevision")?);
        }
        match self.name {
            "capture" => self.args["entryId"] = snapshot["entryId"].clone(),
            "close" if self.args["scope"] == "window" => {
                self.args["affected"] = json!(assigned_leaves(&snapshot["layout"])?);
            }
            "close" => {
                self.args["affected"] = json!([{
                    "paneId":target.pane_id,"paneGeneration":target.pane_generation,
                }])
            }
            "resize" => {
                let layout = nearest_split(&snapshot["layout"], target)
                    .ok_or_else(|| failure("split_not_found", "This pane is not in a split"))?;
                let split = layout["splitId"]
                    .as_str()
                    .ok_or_else(|| protocol("Layout omitted splitId"))?;
                let children = layout["children"]
                    .as_array()
                    .ok_or_else(|| protocol("Layout omitted children"))?;
                if self.args["weights"].as_array().map(Vec::len) != Some(children.len()) {
                    return Err(usage(format!(
                        "The selected split has {} children",
                        children.len()
                    )));
                }
                self.args["splitId"] = json!(split);
                self.args["children"] = json!(assigned_leaves(layout)?);
            }
            _ => (),
        }
        Ok(())
    }
}

fn assigned_leaves(layout: &Value) -> Result<Vec<Value>> {
    if let Some(children) = layout["children"].as_array() {
        return children
            .iter()
            .map(assigned_leaves)
            .try_fold(Vec::new(), |mut leaves, child| {
                leaves.extend(child?);
                Ok(leaves)
            });
    }
    let key = &layout["pane"]["assignment"];
    if key["paneId"].is_string() && key["paneGeneration"].is_u64() {
        return Ok(vec![key.clone()]);
    }
    Err(failure(
        "unassigned_pane",
        "An affected pane has no confirmed assignment",
    ))
}

fn nearest_split<'a>(layout: &'a Value, target: &Target) -> Option<&'a Value> {
    let children = layout["children"].as_array()?;
    for child in children {
        let assignment = &child["pane"]["assignment"];
        if assignment["paneId"] == target.pane_id
            && assignment["paneGeneration"] == target.pane_generation
        {
            return Some(layout);
        }
        if let Some(result) = nearest_split(child, target) {
            return Some(result);
        }
    }
    None
}
