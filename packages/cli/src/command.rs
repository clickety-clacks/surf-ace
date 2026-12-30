use crate::{
    state::Target,
    wire::{browser_control_enabled, failure, protocol, Result},
};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};
use uuid::Uuid;

#[derive(Default)]
pub struct Options {
    pub root: Option<PathBuf>,
    pub service: Option<String>,
    /// Provider/product display name for this controller (DESIGN.md 15.8).
    pub provider: Option<String>,
}

pub enum Command {
    Help(Vec<String>),
    List,
    Requests,
    Switch { url: String, expect: String },
    Status(Uuid, bool),
    Pane { address: String, action: Action },
    Journal(Vec<String>),
    Notes(Vec<String>),
}

pub struct Source {
    pub path: PathBuf,
    pub media_type: &'static str,
}

#[derive(Clone, Copy)]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

impl ScrollDirection {
    pub fn delta(self, distance: f64) -> Value {
        match self {
            Self::Up => json!({"x": 0.0, "y": -distance}),
            Self::Down => json!({"x": 0.0, "y": distance}),
            Self::Left => json!({"x": -distance, "y": 0.0}),
            Self::Right => json!({"x": distance, "y": 0.0}),
        }
    }

    pub fn default_delta(self, view: &Value) -> Result<Value> {
        let axis = match self {
            Self::Up | Self::Down => "height",
            Self::Left | Self::Right => "width",
        };
        let extent = view["viewport"][axis]
            .as_f64()
            .filter(|value| value.is_finite() && *value > 0.0)
            .ok_or_else(|| protocol(format!("Saved browser view omitted viewport.{axis}")))?;
        Ok(self.delta(extent * 0.8))
    }
}

pub struct Action {
    pub name: &'static str,
    pub args: Value,
    pub source: Option<Source>,
    pub capture: Option<PathBuf>,
    pub scroll_default: Option<ScrollDirection>,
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
            "--provider" => opts.provider = Some(value.clone()),
            _ => break,
        }
        tail = rest;
    }
    let mut words = tail.iter().map(String::as_str).collect::<Vec<_>>();
    // DESIGN.md 15.8: a show's friendly chat name is a per-operation input.
    let mut chat = None;
    let mut conversation_ref = None;
    if words.first() == Some(&"show") {
        if let Some(at) = words.iter().position(|word| *word == "--conversation-ref") {
            conversation_ref = Some(
                words
                    .get(at + 1)
                    .ok_or_else(|| usage("Missing --conversation-ref value"))?
                    .to_string(),
            );
            words.drain(at..at + 2);
        }
        if let Some(at) = words.iter().position(|word| *word == "--chat") {
            let value = *words
                .get(at + 1)
                .ok_or_else(|| usage("Missing --chat value"))?;
            chat = Some(value.to_owned());
            words.drain(at..at + 2);
        }
    }
    let mut command = match words.as_slice() {
        [] => return Err(usage("Run surf-ace --help for command syntax")),
        ["--help" | "-h"] => Command::Help(Vec::new()),
        ["help" | "schema", ..] => Command::Help(tail.to_vec()),
        ["list"] => Command::List,
        ["notes", ..] => {
            crate::notes::validate(tail)?;
            Command::Notes(tail.to_vec())
        }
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
                        scroll_default: None,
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
                    scroll_default: None,
                },
            }
        }
        other => {
            if let Some(browser) = parse_browser(other) {
                browser?
            } else {
                return Err(usage("Run surf-ace --help for command syntax"));
            }
        }
    };
    // Snapshotted into the new history entry when the display accepts the show (DESIGN.md 15.8).
    if let Command::Pane { action, .. } = &mut command {
        if action.name == "show" {
            if let Some(reference) = conversation_ref {
                action.args["conversationRef"] = json!(reference);
            }
            if let Some(chat) = chat {
                action.args["friendlyChatName"] = json!(chat);
            }
            if let Some(provider) = &opts.provider {
                action.args["providerName"] = json!(provider);
            }
        }
    }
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
            scroll_default: None,
        },
    }
}

fn parse_ref(value: &str) -> Option<String> {
    let rest = value.strip_prefix('@').unwrap_or(value);
    let digits = rest.strip_prefix('e')?;
    let first = digits.bytes().next()?;
    if !matches!(first, b'1'..=b'9') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!("@{rest}"))
}

fn parse_point(value: &str) -> Result<Value> {
    let (x, y) = value
        .split_once(',')
        .ok_or_else(|| usage("Use X,Y viewport points"))?;
    let x = x
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .ok_or_else(|| usage("Use finite X,Y viewport points"))?;
    let y = y
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .ok_or_else(|| usage("Use finite X,Y viewport points"))?;
    Ok(json!({"x": x, "y": y}))
}

fn validate_key(key: &str) -> Result<()> {
    let invalid = |message: &str| {
        let mut error = failure("invalid_key", message);
        error["details"] = json!({"key": key});
        error
    };
    if key.is_empty() {
        return Err(invalid("Key expression must not be empty"));
    }
    if key == "+" {
        return Ok(());
    }
    let (prefix, final_key) = if let Some(prefix) = key.strip_suffix("++") {
        (Some(prefix), "+")
    } else if let Some((prefix, tail)) = key.rsplit_once('+') {
        (Some(prefix), tail)
    } else {
        (None, key)
    };
    if final_key.is_empty() {
        return Err(invalid("Key expression must end with a key name"));
    }
    if let Some(prefix) = prefix {
        if prefix.is_empty() {
            return Err(invalid("Key modifier must not be empty"));
        }
        for modifier in prefix.split('+') {
            if !matches!(modifier, "Shift" | "Control" | "Alt" | "Meta") {
                return Err(invalid(&format!(
                    "Unknown key modifier {modifier}; use Shift, Control, Alt, or Meta"
                )));
            }
        }
    }
    Ok(())
}

fn parse_scroll_by(addr: &str, dir: &str, rest: &[&str]) -> Result<Command> {
    let direction = match dir {
        "up" => ScrollDirection::Up,
        "down" => ScrollDirection::Down,
        "left" => ScrollDirection::Left,
        "right" => ScrollDirection::Right,
        _ => unreachable!(),
    };
    let (points, tail) = match rest {
        [first, tail @ ..] if !first.starts_with("--") && parse_ref(first).is_none() => {
            let value = first
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite() && *v > 0.0)
                .ok_or_else(|| usage("Scroll distance must be a positive finite number"))?;
            (Some(value), tail)
        }
        _ => (None, rest),
    };
    let target = match tail {
        [] => Value::Null,
        ["--at", point] => json!({"point": parse_point(point)?}),
        [reference] => {
            let reference = parse_ref(reference).ok_or_else(|| {
                usage("Use scroll ADDRESS up|down|left|right [POINTS] [@REF | --at X,Y]")
            })?;
            json!({"ref": reference})
        }
        _ => {
            return Err(usage(
                "Use scroll ADDRESS up|down|left|right [POINTS] [@REF | --at X,Y]",
            ))
        }
    };
    let (delta, scroll_default) = match points {
        Some(distance) => (direction.delta(distance), None),
        None => (Value::Null, Some(direction)),
    };
    Ok(Command::Pane {
        address: addr.into(),
        action: Action {
            name: "browser.scroll",
            args: json!({"target": target, "mode": "by", "delta": delta}),
            source: None,
            capture: None,
            scroll_default,
        },
    })
}

fn parse_browser(words: &[&str]) -> Option<Result<Command>> {
    if !browser_control_enabled() {
        return None;
    }
    Some(match words {
        ["snapshot", addr] => Ok(pane(addr, "browser.snapshot", json!({"interactive": false}))),
        ["snapshot", addr, "--interactive"] => {
            Ok(pane(addr, "browser.snapshot", json!({"interactive": true})))
        }
        ["snapshot", ..] => Err(usage("Use snapshot ADDRESS [--interactive]")),
        ["click", addr, target] => {
            if let Some(reference) = parse_ref(target) {
                Ok(pane(
                    addr,
                    "browser.click",
                    json!({"target": {"ref": reference}}),
                ))
            } else if let Ok(point) = parse_point(target) {
                Ok(pane(
                    addr,
                    "browser.click",
                    json!({"target": {"point": point}}),
                ))
            } else {
                Err(usage("Use click ADDRESS @REF or click ADDRESS X,Y"))
            }
        }
        ["click", ..] => Err(usage("Use click ADDRESS @REF or click ADDRESS X,Y")),
        ["type", addr, "--", text] | ["type", addr, text] => Ok(pane(
            addr,
            "browser.type",
            json!({"target": null, "text": text}),
        )),
        ["type", addr, target, "--", text] | ["type", addr, target, text] => {
            let Some(reference) = parse_ref(target) else {
                return Some(Err(usage("Use type ADDRESS [@REF] TEXT")));
            };
            Ok(pane(
                addr,
                "browser.type",
                json!({"target": {"ref": reference}, "text": text}),
            ))
        }
        ["type", ..] => Err(usage("Use type ADDRESS [@REF] TEXT")),
        ["fill", addr, target, "--", text] | ["fill", addr, target, text] => {
            let Some(reference) = parse_ref(target) else {
                return Some(Err(usage("Use fill ADDRESS @REF TEXT")));
            };
            Ok(pane(
                addr,
                "browser.fill",
                json!({"target": {"ref": reference}, "text": text}),
            ))
        }
        ["fill", ..] => Err(usage("Use fill ADDRESS @REF TEXT")),
        ["press", addr, key] => match validate_key(key) {
            Ok(()) => Ok(pane(
                addr,
                "browser.press",
                json!({"target": null, "key": key}),
            )),
            Err(err) => Err(err),
        },
        ["press", addr, key, target] => match validate_key(key) {
            Ok(()) => match parse_ref(target) {
                Some(reference) => Ok(pane(
                    addr,
                    "browser.press",
                    json!({"target": {"ref": reference}, "key": key}),
                )),
                None => Err(usage("Use press ADDRESS KEY [@REF]")),
            },
            Err(err) => Err(err),
        },
        ["press", ..] => Err(usage("Use press ADDRESS KEY [@REF]")),
        ["scroll", addr, target, "--into-view"] => match parse_ref(target) {
            Some(reference) => Ok(pane(
                addr,
                "browser.scroll",
                json!({"target": {"ref": reference}, "mode": "into_view", "delta": null}),
            )),
            None => Err(usage("Use scroll ADDRESS @REF --into-view")),
        },
        ["scroll", addr, dir @ ("up" | "down" | "left" | "right"), rest @ ..] => {
            parse_scroll_by(addr, dir, rest)
        }
        ["scroll", ..] => Err(usage(
            "Use scroll ADDRESS up|down|left|right [POINTS] [@REF | --at X,Y] or scroll ADDRESS @REF --into-view",
        )),
        ["select", addr, target, values @ ..] if !values.is_empty() => match parse_ref(target) {
            Some(reference) => Ok(pane(
                addr,
                "browser.select",
                json!({"target": {"ref": reference}, "values": values}),
            )),
            None => Err(usage("Use select ADDRESS @REF VALUE...")),
        },
        ["select", ..] => Err(usage("Use select ADDRESS @REF VALUE...")),
        ["back", addr] => Ok(pane(addr, "browser.back", json!({}))),
        ["back", ..] => Err(usage("Use back ADDRESS")),
        ["forward", addr] => Ok(pane(addr, "browser.forward", json!({}))),
        ["forward", ..] => Err(usage("Use forward ADDRESS")),
        ["reload", addr] => Ok(pane(addr, "browser.reload", json!({}))),
        ["reload", ..] => Err(usage("Use reload ADDRESS")),
        _ => return None,
    })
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
    pub fn is_browser_act(&self) -> bool {
        self.name.starts_with("browser.") && self.name != "browser.snapshot"
    }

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
