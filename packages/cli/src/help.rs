use crate::wire::{failure, Result};
use serde_json::{json, Value};

const COMMANDS: &[(&str, &str, &str)] = &[
    ("list", "list", "Read the selected fleet directory"),
    ("fleet switch", "fleet switch --to URL --expect-fleet FLEET_ID", "Select another fleet after confirming its identity"),
    ("show", "show ADDRESS URL | show ADDRESS --html|--markdown|--pdf|--image|--video|--canvas FILE | show ADDRESS --terminal URL", "Commit a website, authored file, or supported terminal target"),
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
    ("annotations watch", "annotations watch --consumer-id NAME [--from CURSOR]", "Open a new durable annotation consumer and stream NDJSON"),
    ("annotations resume", "annotations resume --consumer-id NAME", "Resume the consumer from its acknowledged position"),
    ("annotations ack", "annotations ack --consumer-id NAME (--cursor CURSOR | --gap-id ID)", "Acknowledge processed records or a history gap"),
    ("annotations retire", "annotations retire --consumer-id NAME --expect-ack CURSOR|none --discard-unacknowledged", "Retire a consumer at its expected acknowledgement"),
    ("annotations remove", "annotations remove ADDRESS FRAME_ID STROKE_ID...", "Remove local overlay strokes"),
];

pub fn document(words: &[String]) -> Result<Value> {
    let kind = words.first().map(String::as_str).unwrap_or("help");
    let target = words.get(1..).unwrap_or(&[]).join(" ");
    let mut commands = COMMANDS
        .iter()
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
        "options":["--service URL","--state-root DIR"],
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
            description["resultSchema"] = json!({
                "type":"object","required":["v","type"],
                "properties":{"v":{"const":1},"type":{"type":"string"}},
            });
        }
        return Ok(
            json!({"ok":true,"command":kind,"result":{"global":global,"command":description}}),
        );
    }
    Ok(json!({"ok":true,"command":kind,"result":{"global":global,"commands":commands}}))
}
