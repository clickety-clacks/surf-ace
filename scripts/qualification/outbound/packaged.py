"""Product scenario entry for the packaged two-build runner."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
from threading import Thread
from types import SimpleNamespace

from drive import ProofError, Run, panes, qualify, read_display_state, require, seed_journal, wait_for


PHASES = ("seed-first", "save-first-offline", "observe-upgrade-offline", "verify-upgrade", "fresh-second")
COLORS = ("d93636", "246bce")
CARD = b"""<!doctype html><style>
html,body{margin:0;width:100%;height:100%}body{display:flex}
div{width:50%;height:100%}.left{background:#d93636}.right{background:#246bce}
</style><div class="left"></div><div class="right"></div>"""


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Length", str(len(CARD)))
        self.end_headers()
        self.wfile.write(CARD)

    def log_message(self, *_):
        pass


def guide(run, skill, displays):
    require(skill.is_file() and skill.stat().st_size, "packaged skill is missing")
    directory = wait_for(run.list, lambda value: len({window["installationId"] for window in value["windows"]
                                                      if window["online"] and window["panes"]}) == displays)
    selected = sorted(panes(directory).values(), key=lambda value: value["address"])
    require(selected, "packaged display has no targetable pane")
    pane = selected[0]
    address = pane["address"]
    for target in selected:
        require(not run.cli("a", "history", target["address"])["history"],
                f"{target['address']}: fresh packaged profile already has content history")
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as site:
        Thread(target=site.serve_forever, daemon=True).start()
        try:
            url = f"http://127.0.0.1:{site.server_port}/protected"
            web = run.ready_to_capture("a", run.cli("a", "show", address, url, failure=True))
            observed = run.capture("a", address, "framing-protected", web["entryId"])
            proof = Path(__file__).with_name("check-fixture-pixels.mjs")
            check = subprocess.run(["node", proof, run.directory / observed["file"], *COLORS],
                                   capture_output=True, text=True)
            require(check.returncode == 0, f"protected web capture misses fixture pixels: {check.stderr}")
            run.record({"type": "protectedWebsitePixels", "pixels": json.loads(check.stdout)})
        finally:
            site.shutdown()

    authored = run.directory / "authored.html"
    authored.write_bytes(CARD)
    show = run.ready_to_capture("a", run.cli("a", "show", address, "--html", authored, failure=True))
    history = run.cli("a", "history", address)
    require([entry["entryId"] for entry in history["history"]] == [web["entryId"], show["entryId"]]
            and history["entryId"] == show["entryId"], "packaged guide entries are absent or reordered")
    drawing = None
    for target in selected[1:]:
        target_address = target["address"]
        entry = run.ready_to_capture("a", run.cli("a", "show", target_address, "--html", authored, failure=True))
        drawing = {"address": target_address, "windowId": target["windowId"], "paneId": target["paneId"],
                   "entryId": entry["entryId"]}
    return {address: {"entryId": show["entryId"], "colors": list(COLORS)}}, drawing


def observe_ui(run, phase, context_file, context, target):
    executable = context.get("uiDriver") or os.environ.get("SURF_ACE_QUALIFICATION_UI")
    (run.directory / "drawing-target.json").write_text(json.dumps(target, indent=2) + "\n")
    if executable:
        stderr_path = run.directory / "ui-driver.stderr.log"
        with stderr_path.open("wb") as stderr:
            result = subprocess.run(
                [executable, phase, context_file], stdout=subprocess.PIPE, stderr=stderr, text=True,
            )
        require(result.returncode == 0, f"{phase}: UI driver exited with status {result.returncode}. See {stderr_path}.")
        observation = json.loads(result.stdout)
    else:
        checkpoints = context.get("annotationCheckpoints")
        require(checkpoints, "packaged drawing phases need annotationCheckpoints or an executable UI driver")
        task = {"seed-first": "Draw and press Done while connected",
                "save-first-offline": "Draw a distinct frame, press Done offline and record its pending delivery",
                "observe-upgrade-offline": "Observe the saved frame and pending delivery while still offline"}[phase]
        run.prompt(f"{task} on {target['address']}. Save observation {phase!r} in {checkpoints}.")
        observation = json.loads(Path(checkpoints).read_text())[phase]
    expected = {"seed-first": "drawn", "save-first-offline": "pending", "observe-upgrade-offline": "pending"}
    require(observation.get("delivery") == expected[phase], f"{phase}: unexpected UI delivery state")
    image = Path(observation["screenshot"])
    require(image.is_file() and image.stat().st_size, f"{phase}: missing UI recording evidence")
    require(all(observation[key] == target[key] for key in ("windowId", "paneId", "entryId")),
            f"{phase}: observed a different drawing pane or entry")
    run.record({"type": "uiObservation", "phase": phase, "observation": observation})
    return observation


def run_phase(phase, file):
    context = json.loads(file.read_text())
    evidence = Path(context["evidenceDir"]).resolve()
    baseline = Path(context.get("baseline", evidence / "outbound-baseline.json")).resolve()
    mode = context.get("annotationMode", "unattended")
    require(mode in ("unattended", "checkpoints"), f"unknown annotationMode: {mode}")
    with_annotations = mode == "checkpoints"
    args = SimpleNamespace(
        cli=Path(context["cli"]), state_root=Path(context["cliState"]), service=context["serviceUrl"],
        evidence=evidence / f"outbound-{phase}", site=None, review_screens=bool(with_annotations),
        baseline=baseline, stage=phase,
    )
    run = Run(args)
    if phase in ("seed-first", "fresh-second"):
        deterministic, drawing = guide(run, Path(context["skill"]), context.get("displays", 1))
        run.manual = False
        snapshot = read_display_state(run, deterministic)
        snapshot["deterministic"] = deterministic
        if phase == "fresh-second":
            previous = json.loads(baseline.read_text())
            require(snapshot["fleetId"] != previous["fleetId"], "fresh build reused the upgrade fleet")
            (run.directory / "fresh.json").write_text(json.dumps(snapshot, indent=2) + "\n")
        else:
            if with_annotations:
                require(drawing, "annotation upgrade requires a separate pane from the deterministic capture")
                run.manual = True
                snapshot["drawingTarget"] = drawing
                snapshot["annotation"] = seed_journal(run, lambda: observe_ui(run, phase, file, context, drawing))
                source = snapshot["annotation"]["first"]["record"]
                require(source["entryId"] == drawing["entryId"]
                        and source["source"]["windowId"] == drawing["windowId"]
                        and source["source"]["paneId"] == drawing["paneId"], "online journal frame used another pane")
            baseline.parent.mkdir(parents=True, exist_ok=True)
            baseline.write_text(json.dumps(snapshot, indent=2) + "\n")
        return
    if phase == "verify-upgrade":
        run.manual = False
        if not with_annotations:
            args.stage = "observe"
        observation = context.get("observation")
        qualify(run, args, Path(observation).resolve() if observation else None)
        return

    require(with_annotations, f"{phase} requires annotationMode checkpoints")
    prior = json.loads(baseline.read_text())
    observed = observe_ui(run, phase, file, context, prior["drawingTarget"])
    frozen = {key: observed[key] for key in
              ("windowId", "paneId", "entryId", "frameId", "viewport", "strokes", "imageSha256")}
    if phase == "save-first-offline":
        require(frozen["frameId"] != prior["annotation"]["first"]["record"]["frame"]["frameId"]
                and frozen["strokes"] and frozen["imageSha256"], "missing distinct saved offline drawing")
        prior["annotation"]["offline"] = frozen
        baseline.write_text(json.dumps(prior, indent=2) + "\n")
    else:
        require(frozen == prior["annotation"]["offline"], "reopened offline drawing or frozen image changed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=PHASES)
    parser.add_argument("context", type=Path)
    args = parser.parse_args()
    try:
        run_phase(args.phase, args.context.resolve())
    except (ProofError, OSError, KeyError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
