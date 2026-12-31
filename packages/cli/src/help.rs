use crate::wire::{browser_control_enabled, failure, Result};
use serde_json::{json, Value};

const COMMANDS: &[(&str, &str, &str)] = &[
    ("notes list", "notes list [--state open|closed] [--status pending|accepted|answered|outstanding] [--unassigned] [--conversation-ref REFERENCE] [--responder-id ID]", "Find saved notes and outstanding or unassigned requests; reading leaves work untouched"),
    ("notes get", "notes get NOTE_ID [--revision REVISION_ID]", "Read saved revisions, context and ink; download verified clean and marked assets"),
    ("notes request", "notes request REQUEST_ID", "Read the exact sent revision and its verified assets, even after a later edit"),
    ("notes accept", "notes accept REQUEST_ID [--responder-id ID] [--acceptance-id ID] [--accepting-conversation-ref REFERENCE]", "Record final ownership with a permanent acceptance ID and optional accepting provenance; session end does not release it; responder defaults to saved CLI identity"),
    ("notes reply", "notes reply REQUEST_ID TEXT [--responder-id ID] [--reply-id ID] [--acceptance-id ID]", "Save and send an independently identified reply; answer the request without closing the note"),
    ("notes wait", "notes wait [--state open|closed] [--status pending|outstanding] [--unassigned] [--conversation-ref REFERENCE] [--responder-id ID]", "Block for available work; reconnect and query again after connection loss; accept separately"),
    ("notes pending", "notes pending", "Recover saved uncertain Notes operations in the selected fleet"),
    ("notes retry", "notes retry OPERATION_ID", "Retry a saved accept or reply with its original identity and payload; obsolete retirement operations remain retained and are not transmitted"),
    ("notes bridge", "notes bridge --tightbeam enabled", "Opt in to deduplicated direct Tightbeam wakes for durable pending routed requests; accepted work stays silent; requires the Tightbeam CLI"),
    ("list", "list", "Read the selected fleet directory"),
    ("fleet switch", "fleet switch --to URL --expect-fleet FLEET_ID", "Select another fleet after confirming its identity"),
    ("show", "show ADDRESS URL | show ADDRESS --html|--markdown|--pdf|--image|--video|--canvas FILE | show ADDRESS --terminal URL [--chat NAME] [--conversation-ref REFERENCE]", "Commit a website, authored file, or supported terminal target; the pane shows who pushed it as the --chat name and the --provider product name; a file show also sends the file's absolute path, which the display's Reload reads again"),
    ("status", "status REQUEST_ID", "Read a receipt in its original fleet"),
    ("retry", "retry REQUEST_ID", "Reconcile and replay a confirmed uncommitted request using its original identity"),
    ("requests", "requests", "Find saved request IDs, including after interruption before output"),
    ("capture", "capture ADDRESS --out FILE [--include-drawings]", "Save the captured presentation"),
    ("open", "open ADDRESS", "Open a new window on the owning display"),
    ("split", "split ADDRESS [--direction horizontal|vertical] [--count N]", "Split a pane; count includes the retained pane"),
    ("resize", "resize ADDRESS --weights W,...", "Resize the selected pane's nearest split"),
    ("rename", "rename ADDRESS NAME | rename ADDRESS --clear", "Set or clear the display title"),
    ("close", "close ADDRESS [--window]", "Close a pane or its containing window"),
    ("inspect", "inspect ADDRESS", "Read saved layout, current entry, and history"),
    ("history", "history ADDRESS [back|forward]", "Read or navigate committed history"),
    ("clear", "clear ADDRESS", "Clear the current pane"),
    ("read", "read ADDRESS", "Read entry, selection, viewport, and drawing delivery state"),
    ("native list", "native list ADDRESS", "List native targets supported by the selected display"),
    ("native launch", "native launch ADDRESS --app APP --confirm [--attach] [--cwd DIR] [--env KEY=VALUE] [-- ARGS...]", "Launch or attach a supported native target"),
    ("native status", "native status ADDRESS", "Observe the native host and applied presentation"),
    ("native register", "native register ADDRESS --spec FILE", "Register a native target intent"),
    ("native apply", "native apply ADDRESS TARGET_ID", "Apply a registered native target"),
    ("annotations watch", "annotations watch --consumer-id NAME [--from CURSOR]", "Open a new durable annotation consumer and stream NDJSON, reconnecting after a lost connection"),
    ("annotations resume", "annotations resume --consumer-id NAME", "Resume the consumer from its acknowledged position, reconnecting after a lost connection"),
    ("annotations ack", "annotations ack --consumer-id NAME (--cursor CURSOR | --gap-id ID)", "Acknowledge processed records or a history gap"),
    ("annotations retire", "annotations retire --consumer-id NAME --expect-ack CURSOR|none --discard-unacknowledged", "Retire a consumer at its expected acknowledgement"),
    ("annotations remove", "annotations remove ADDRESS FRAME_ID STROKE_ID...", "Remove local overlay strokes"),
];

const BROWSER_COMMANDS: &[(&str, &str, &str)] = &[
    (
        "snapshot",
        "snapshot ADDRESS [--interactive]",
        "Inspect the pane's current web page and return element refs",
    ),
    (
        "click",
        "click ADDRESS (@REF | X,Y)",
        "Click an element by ref or viewport point",
    ),
    (
        "type",
        "type ADDRESS [@REF] TEXT",
        "Type text key by key into a ref or the focused element",
    ),
    (
        "fill",
        "fill ADDRESS @REF TEXT",
        "Replace an editable element's value",
    ),
    (
        "press",
        "press ADDRESS KEY [@REF]",
        "Press a key or modifier combination",
    ),
    (
        "scroll",
        "scroll ADDRESS (up|down|left|right [POINTS] [@REF | --at X,Y] | @REF --into-view)",
        "Scroll the page, an element's scroller, or bring a ref into view",
    ),
    (
        "select",
        "select ADDRESS @REF VALUE...",
        "Select option values or labels in a <select> element",
    ),
    (
        "back",
        "back ADDRESS",
        "Navigate back in the page's session history",
    ),
    (
        "forward",
        "forward ADDRESS",
        "Navigate forward in the page's session history",
    ),
    ("reload", "reload ADDRESS", "Reload the current page"),
];

pub fn document(words: &[String]) -> Result<Value> {
    let kind = words.first().map(String::as_str).unwrap_or("help");
    let target = words.get(1..).unwrap_or(&[]).join(" ");
    let extra = if browser_control_enabled() {
        BROWSER_COMMANDS
    } else {
        &[]
    };
    let mut commands = COMMANDS
        .iter()
        .chain(extra.iter())
        .filter(|(name, _, _)| {
            target.is_empty()
                || target == *name
                || name
                    .strip_prefix(&target)
                    .is_some_and(|tail| tail.starts_with(' '))
        })
        .map(|(name, usage, description)| json!({"name":name,"usage":usage,"summary":description}))
        .collect::<Vec<_>>();
    if commands.is_empty() || (kind == "schema" && commands.len() != 1) {
        return Err(failure(
            "usage",
            "Select a command shown by surf-ace --help",
        ));
    }
    let global = json!({
        "binary":"surf-ace",
        "version":env!("SURF_ACE_BUILD_VERSION"),
        "options":["--service URL","--state-root DIR","--provider NAME"],
        "environment":["SURF_ACE_URL"],
        "address":"Pane number or full address",
        "cursor":"ann1:EPOCH:SEQ",
    });
    if commands.len() == 1 {
        let mut description = commands.pop().expect("one command");
        if kind == "schema" {
            description["inputSchema"] = json!({
                "type":"array","items":{"type":"string"},"description":description["usage"],
            });
            let is_snapshot = description["name"] == "snapshot";
            description["resultSchema"] = if is_snapshot {
                json!({
                    "type": "object",
                    "required": ["v", "type", "state", "browser"],
                    "properties": {
                        "v": {"const": 1},
                        "type": {"const": "result"},
                        "state": {"type": "string"},
                        "controllerId": {"type": "string"},
                        "requestId": {"type": "string"},
                        "outline": {"type": "string"},
                        "browser": {
                            "type": "object",
                            "required": ["view", "frames", "nodes"],
                            "properties": {
                                "view": {
                                    "type": "object",
                                    "required": [
                                        "browserEpoch", "entryId", "contentRevision", "documentId",
                                        "url", "title", "loading", "drawingMode", "viewport"
                                    ]
                                },
                                "frames": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "required": ["frame", "parent", "owner", "url", "origin", "rect", "available"]
                                    }
                                },
                                "nodes": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "required": ["ref", "role", "name", "frame", "rect", "inViewport", "states"]
                                    }
                                }
                            }
                        }
                    }
                })
            } else {
                json!({
                    "type":"object","required":["v","type"],
                    "properties":{"v":{"const":1},"type":{"type":"string"}},
                })
            };
        }
        if kind == "schema" {
            let name = description["name"].as_str().unwrap_or("");
            let (wire_type, required): (&str, &[&str]) = match name {
                "notes list" => ("notes.listed", &["notes", "requests"]),
                "notes get" | "notes request" => {
                    ("notes.got", &["note", "revisions", "requests", "replies"])
                }
                "notes accept" | "notes reply" | "notes retry" => {
                    ("notes.committed", &["receipt", "operationId"])
                }
                "notes wait" => ("notes.available", &["requests"]),
                "notes pending" => ("notes.pending", &["operations"]),
                _ => ("", &[]),
            };
            if !wire_type.is_empty() {
                let mut fields = vec!["v", "type"];
                fields.extend_from_slice(required);
                description["resultSchema"] = json!({
                    "type":"object", "required":fields,
                    "properties":{"v":{"const":1}, "type":{"const":wire_type}},
                    "description":"store-v1 Notes records; get/request add verified cleanImagePath and markedPreviewPath to each view, and legacy.cleanImagePath for preserved legacy captures. Errors use type:error; uncertain writes include operationId and recovery.",
                });
            }
        }
        return Ok(
            json!({"ok":true,"command":kind,"result":{"global":global,"command":description}}),
        );
    }
    Ok(json!({"ok":true,"command":kind,"result":{"global":global,"commands":commands}}))
}
