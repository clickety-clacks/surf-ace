use crate::{
    state::{self, State},
    wire::{self, expect_type, failure, local, protocol, Blob, Connection, Result},
};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    thread,
    time::Duration,
};
use uuid::Uuid;

fn cursor(value: &str, allow_empty: bool) -> Result<Value> {
    let fields = value.split(':').collect::<Vec<_>>();
    if let ["ann1", epoch, sequence] = fields.as_slice() {
        let n = wire::decimal(sequence).ok();
        if !epoch.is_empty() && n.is_some_and(|n| allow_empty || n > 0) {
            return Ok(json!({"epoch":epoch,"sequence":sequence}));
        }
    }
    Err(failure(
        "invalid_cursor",
        "Use the cursor from the annotation output (ann1:EPOCH:SEQ)",
    ))
}

fn printable_cursor(value: &Value) -> Option<String> {
    Some(format!(
        "ann1:{}:{}",
        value["epoch"].as_str()?,
        value["sequence"].as_str()?
    ))
}

fn output(mut event: Value) -> Result<()> {
    for key in [
        "cursor",
        "ackCursor",
        "initialFromCursor",
        "availableFromCursor",
        "headCursor",
        "requestedCursor",
        "throughCursor",
        "expectedAckCursor",
        "discardedFromCursor",
        "discardedThroughCursor",
    ] {
        if let Some(text) = printable_cursor(&event[key]) {
            event[format!("{key}Text")] = json!(text);
        }
    }
    let stdout = io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "{event}")
        .and_then(|_| out.flush())
        .map_err(local)
}

struct Input<'a> {
    action: &'a str,
    consumer: &'a str,
    from: Option<&'a str>,
    cursor: Option<&'a str>,
    gap: Option<&'a str>,
    expected: Option<&'a str>,
    discard: bool,
}

impl<'a> Input<'a> {
    fn parse(words: &'a [String]) -> Result<Self> {
        let [_, action, tail @ ..] = words else {
            return Err(protocol("Missing annotation action"));
        };
        let mut start = None;
        let mut input = Self {
            action,
            consumer: "",
            from: None,
            cursor: None,
            gap: None,
            expected: None,
            discard: false,
        };
        let bad = || failure("usage", "Run surf-ace help annotations for argument syntax");
        let args = tail.iter().map(String::as_str).collect::<Vec<_>>();
        let mut args = args.as_slice();
        while !args.is_empty() {
            args = match args {
                ["--discard-unacknowledged", rest @ ..] => {
                    input.discard = true;
                    rest
                }
                [flag, value, rest @ ..] => {
                    match *flag {
                        "--consumer-id" if start.is_none() => start = Some(*value),
                        "--from" if input.from.is_none() => input.from = Some(*value),
                        "--cursor" if input.cursor.is_none() => input.cursor = Some(*value),
                        "--gap-id" if input.gap.is_none() => input.gap = Some(*value),
                        "--expect-ack" if input.expected.is_none() => input.expected = Some(*value),
                        _ => return Err(bad()),
                    }
                    rest
                }
                _ => return Err(bad()),
            };
        }
        input.consumer = start.filter(|value| !value.is_empty()).ok_or_else(bad)?;
        let valid = match input.action {
            "watch" => {
                input.cursor.is_none()
                    && input.gap.is_none()
                    && input.expected.is_none()
                    && !input.discard
            }
            "resume" => {
                input.from.is_none()
                    && input.cursor.is_none()
                    && input.gap.is_none()
                    && input.expected.is_none()
                    && !input.discard
            }
            "ack" => {
                input.from.is_none()
                    && input.expected.is_none()
                    && !input.discard
                    && input.cursor.is_some() != input.gap.is_some()
            }
            "retire" => {
                input.from.is_none()
                    && input.cursor.is_none()
                    && input.gap.is_none()
                    && input.expected.is_some()
                    && input.discard
            }
            _ => false,
        };
        if !valid {
            return Err(bad());
        }
        Ok(input)
    }
}

pub fn run(
    state: &State,
    mut connection: Connection,
    controller: &str,
    hint: Option<&str>,
    words: &[String],
) -> Result<Option<Value>> {
    let input = Input::parse(words)?;
    let fleet = connection.fleet.id.clone();
    let path = state.consumer_path(&fleet, input.consumer);
    match input.action {
        "ack" => {
            let lease: String = state::read_optional(&path).map_err(local)?.ok_or_else(|| {
                failure(
                    "consumer_lease_missing",
                    "Watch or resume this consumer with the same state root first",
                )
            })?;
            let request = if let Some(value) = input.cursor {
                json!({"type":"annotation.ack","consumerId":input.consumer,"leaseId":lease,"throughCursor":cursor(value, false)?})
            } else {
                json!({"type":"annotation.gap.ack","consumerId":input.consumer,"leaseId":lease,"gapId":input.gap})
            };
            let reply = connection.exchange(request).map_err(|error| {
                unanswered(error, "The acknowledgement may have been recorded. Resume this consumer and check ackCursor before acknowledging again")
            })?;
            let reply = expect_type(reply, "annotation.acked")?;
            matching_consumer(&reply, input.consumer)?;
            if reply.get("gapId") != input.gap.map(Value::from).as_ref() {
                return Err(protocol("Acknowledgement does not match the requested gap"));
            }
            if printable_cursor(&reply["ackCursor"]).is_none() {
                return Err(protocol("Acknowledgement omitted its cursor"));
            }
            output(reply)?;
            Ok(None)
        }
        "retire" => {
            let expected = input.expected.expect("retire arguments are validated");
            let expected = if expected == "none" {
                Value::Null
            } else {
                cursor(expected, true)?
            };
            let reply = connection
                .exchange(json!({
                    "type":"annotation.retire","consumerId":input.consumer,
                    "expectedAckCursor":expected,"discardUnacknowledged":true,
                }))
                .map_err(|error| {
                    unanswered(
                        error,
                        "The consumer may have been retired. Repeat this command to make sure",
                    )
                })?;
            let reply = expect_type(reply, "annotation.retired")?;
            matching_consumer(&reply, input.consumer)?;
            output(reply)?;
            Ok(None)
        }
        _ => {
            let mut request =
                json!({"type":format!("annotation.{}",input.action),"consumerId":input.consumer});
            if let Some(value) = input.from {
                request["fromCursor"] = cursor(value, false)?;
            }
            let reply = connection.exchange(request).map_err(|error| {
                unanswered(error, "The consumer may have been opened. Use annotations resume, or watch again if it does not exist")
            })?;
            let mut reply = expect_type(reply, "annotation.watching")?;
            loop {
                matching_consumer(&reply, input.consumer)?;
                let lease = required_id(&reply, "leaseId")?.to_owned();
                state::save_json(&path, &lease).map_err(local)?;
                output(reply)?;
                match stream(state, &mut connection, input.consumer, &lease) {
                    Ok(()) => return Ok(None),
                    Err(error) if interrupted(&error) => {}
                    Err(error) => return Err(error),
                }
                let mut delay_ms = 250u64;
                loop {
                    if state
                        .fleet()
                        .map_err(local)?
                        .is_none_or(|binding| binding.id != fleet)
                    {
                        return Err(failure(
                            "fleet_mismatch",
                            "The state directory now selects a different fleet",
                        ));
                    }
                    let jitter = (Uuid::new_v4().as_u128() % u128::from(delay_ms + 1)) as u64;
                    thread::sleep(Duration::from_millis(jitter));
                    let previous = connection.fleet.url.clone();
                    if let Ok(mut next) = wire::locate(hint, controller, Some(&fleet), &[&previous])
                    {
                        let request =
                            json!({"type":"annotation.resume","consumerId":input.consumer});
                        let resumed = next
                            .exchange(request)
                            .and_then(|message| expect_type(message, "annotation.watching"));
                        match resumed {
                            Ok(message) => {
                                reply = message;
                                if !state.remember_fleet(&next.fleet).map_err(local)? {
                                    return Err(failure(
                                        "fleet_mismatch",
                                        "The state directory now selects a different fleet",
                                    ));
                                }
                                connection = next;
                                break;
                            }
                            Err(error) if interrupted(&error) => {}
                            Err(error) => return Err(error),
                        }
                    }
                    delay_ms = (delay_ms * 2).min(30_000);
                }
            }
        }
    }
}

fn unanswered(mut error: Value, advice: &str) -> Value {
    if interrupted(&error) {
        let reason = error["message"]
            .as_str()
            .unwrap_or("The connection was lost");
        error["message"] = json!(format!("{reason}. {advice}"));
    }
    error
}

fn interrupted(error: &Value) -> bool {
    matches!(
        error["code"].as_str(),
        Some("service_unavailable" | "transfer_interrupted")
    )
}

fn required_id<'a>(event: &'a Value, key: &str) -> Result<&'a str> {
    event[key]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| protocol(format!("Annotation message omitted {key}")))
}

fn matching_consumer(event: &Value, consumer: &str) -> Result<()> {
    if event["consumerId"] == consumer {
        Ok(())
    } else {
        Err(protocol(
            "Annotation response belongs to a different consumer",
        ))
    }
}

fn stream(state: &State, connection: &mut Connection, consumer: &str, lease: &str) -> Result<()> {
    loop {
        let mut event = connection.event()?;
        if event["type"] == "error" {
            return Err(event);
        }
        matching_consumer(&event, consumer)?;
        required_id(&event, "eventId")?;
        if required_id(&event, "leaseId")? != lease {
            return Err(protocol("Annotation event belongs to a different lease"));
        }
        match event["type"].as_str() {
            Some("annotation.record") => {
                if let Some(image) = event["record"]["frame"]
                    .get("image")
                    .filter(|v| !v.is_null())
                {
                    let blob = Blob::read(image)?;
                    let path = state.annotation_image(&blob.sha256);
                    connection.download(&blob, &path, None)?;
                    event["imagePath"] = json!(path);
                }
                output(event)?;
            }
            Some("annotation.history_gap") => {
                required_id(&event, "gapId")?;
                output(event)?;
            }
            Some("annotation.lease_replaced" | "annotation.consumer_retired") => {
                output(event)?;
                return Ok(());
            }
            _ => return Err(protocol("Unexpected annotation message")),
        }
    }
}
