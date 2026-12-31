# Customer-boundary release checks

These checks implement the approved release-only customer boundary: references
must resolve for the customer, and an outside reader must flag text that assumes
the author's organization. They add no pull-request protection or installed
agent guidance.

The existing standalone release workflow retains its separate immutable product
and tooling tags, native duplicate-build comparisons, Linux/macOS tests, iOS
tests, smoke and paired upgrade gates. Assembly inventories the final manifest
and asset bytes, including regular tar/zip members and packed Electron ASAR
files. The customer-reading scope is documentation (Markdown, plain text and manuals),
shipped skills, public README, exported native help, release manifest/checksums
and frozen release notes. Each implementation bundle, source map, test/support
file, binary, third-party runtime and non-regular archive member remains in the
file inventory with an explicit skip reason; JavaScript template literals are
not customer instructions. Server launcher usage and systemd runtime prerequisite
paths are exported as mechanical evidence, without feeding implementation source
to B. The public
README comes from the pinned product checkout; CLI help comes from executables
in the native built archives, captured by the existing build lanes. No product
checkout file substitutes for a packaged operating skill.

Check A reads commands only inside Markdown code spans and fences, and checks
those commands and flags against captured packaged help,
relative links and paths against package entries, named skills/roles/rules,
public HTTP links without authentication and internal record identifiers.
Archive-relative references resolve to exact inventoried members, including paths
relative to the extraction root. Public README links resolve against that pinned
product commit when they name source-tree files. Runtime prerequisites use exact
packaged service declarations; the macOS Applications destination uses Apple's
public standard-directory documentation. These are recorded resolutions, not
checks against the release runner's own filesystem. Example
URLs and parameterized paths are recorded or recognized as examples, not fetched
from the release runner. Unresolved references block; rewrite them or obtain the
product owner's explicit exact file/passage approval in
`scripts/release/customer-boundary/allowlist.json`. It starts empty. An approver
string is evidence of an approval, not an approval service: the release owner
must establish that the product owner actually approved the entry.

Check A is a mechanical parser, not a proof that every semantic reference in
arbitrary prose was recognized. Check B reads all inventoried package-owned text
and flags organizational assumptions, including those with no broken reference.
Optional Tightbeam references use `public-integrations.json`: an explicitly
pinned public release tag, peeled source commit and SHA-256 of that release's
CLI help source. A fetches the public release/tag/source anonymously, scopes each
command to its own help entry and checks its flags there. Reports retain the
release URL, source URL, commit, source digest and help-entry digest. This is
versioned public command proof, not a minimum-version restriction or permission
to invoke an internal tool. A changed pin or unsupported command/flag blocks.
External source text is not added to B's package-owned text inputs.

The inventory is retained with clean or blocked Check A evidence for 90 days.
Blocked A also retains the candidate, but fails assembly and therefore publication.

## Off-CI handoff without rebuilding

Dispatch this workflow at the selected immutable tooling tag with `phase=prepare`,
`run_smoke=true`, `run_linux_smoke_only=false`, both product pins, and the existing
first-candidate upgrade inputs. Leave the retired `publish_release` input false:
true is explicitly refused. Prepare runs the existing builds, native comparisons,
platform tests, smoke and paired upgrade checks; the `qualify` job has the former
publisher's prerequisites and retains `release-qualification-attempt-N` only when
they pass. It never publishes. Incomplete diagnostic prepares can retain package
artifacts, but cannot produce a qualified handoff.

Download the qualification record, `customer-boundary-qualified-attempt-N` and candidate
from that exact prepare run. Record the run ID and immutable qualification
artifact ID. Run Check B outside CI using the existing signed-in blank-reader recipe as an
explicit command. The command receives a prompt on stdin and emits JSON on
stdout. It receives `--model MODEL` matching the report (an explicit existing
`--model` argument must match). The system instruction is included in the input
prompt; the adapter supplies its own equivalent model-system setting and isolation. Its authentication must work with a fresh empty HOME; use the existing
signed-in reader adapter, not a copied organization configuration. It must supply
an isolated model with the provided system prompt, no settings, tools, MCP,
slash commands, persisted sessions or organization context. A compatible Claude
invocation uses `--bare -p --system-prompt`, empty `--setting-sources`,
`--strict-mcp-config --mcp-config '{"mcpServers":{}}' --tools ''`,
`--disable-slash-commands --no-session-persistence`. The adapter owns authentication
only; model credentials never enter CI.

```sh
# Set CUSTOMER_READER_BLANK_TERMS privately to a JSON array of organization-only
# terms. Set READER_COMMAND to the existing isolated signed-in reader adapter.
python3 scripts/release/customer-boundary/check_customer_reader.py inventory.json \
  --reader-command "$READER_COMMAND" --model "$READER_MODEL" \
  --output check-b.json
```

Each call uses a new empty working directory and HOME/XDG locations. A blankness
probe must report no tools or known private terms before product text is read.
The only product context is the public README, package inventory, and text being
read. Findings retain exact file, quote, reason, quote validation and any exact
approval. Failed attempts retry once; rejected findings survive a clean retry.
Private full reports bind the inventory digest, manifest digest, every asset digest, product
and tooling identity and original assembly run/attempt. Retain blocked reports
as well as clean reports with private release-owner evidence. A stand-in reader verifies
wiring only and cannot clear a real release.

Submit only a clean public publication projection with
`customer_reader_report_json`; no report host or model credential is needed.
Keep the full original report, reader argv, local paths, access material and all
retry diagnostics in private release-owner evidence. Do not upload that raw
report to public Actions or a public report URL.

Create the projection privately against the exact qualified inventory:

```sh
python3 scripts/release/customer-boundary/publication_projection.py \
  --report check-b.json --inventory inventory.json \
  --output check-b-publication.json

gh workflow run release-tightbeam.yml --ref "$TOOLING_TAG" \
  -f phase=publish-prepared \
  -f product_tag="$PRODUCT_TAG" -f tooling_tag="$TOOLING_TAG" \
  -f product_commit="$PRODUCT_COMMIT" -f prepared_run_id="$PREPARED_RUN_ID" \
  -f qualification_artifact_id="$QUALIFICATION_ARTIFACT_ID" \
  -F customer_reader_report_json=@check-b-publication.json
```

The helper retains only the existing verifier's publication fields: check and
digest kind; package, source and inventory bindings; the known public candidate
identity; blankness; the exact customer-surface read list; and clean/errors/findings
state. Every finding keeps its file, exact quote and quote-exact state for the
same immutable allowlist check. Reader explanations, approval annotations,
command lines, model metadata, skip-list duplication and retry-call diagnostics
are omitted. The helper refuses a blocked or mismatched report rather than
clearing errors or findings. The full report remains private release-owner evidence. The qualified package
inventory still records all skipped files without private reader diagnostics.

Alternatively, an already authorized URL may serve only this same public-safe
projection and contain no credentials or private access material. Supply exactly
one transport; missing, ambiguous, malformed or mismatched input is refused.
Actions reads the inputs directly from its authenticated `GITHUB_EVENT_PATH`
file: raw report JSON and URLs never enter logged step env or shell arguments.
The accepted public artifact contains only the projection. Refusal artifacts and
logs use a fixed message and never serialize supplied content, URLs, paths or
provider errors. Inspect the full evidence privately to diagnose a refusal.
Both transports still feed the unchanged evidence verifier.

GitHub documents a [65,535-character limit for workflow-dispatch inputs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch).
Representative size evidence from the 17-surface published v0.3.12 inventory and
a protocol stand-in reader (not a real model verdict): the full private report
was 658,095 bytes. Its public projection was 1,917 ASCII characters, and a sample
complete dispatch request with the other release inputs was 2,361 characters.
Measure the actual projection because surface names and approved findings vary.
This is size evidence, not a new application limit or release acceptance.

The same immutable tooling tag must be used for prepare and publish-prepared.
Integrate this transport support before choosing that tooling tag and preparing;
a successful prepare pins its tooling SHA. The independently selected product
commit can stay the same. Prepare jobs remain skipped during publish-prepared,
and there is still one publication path: the existing publisher.

Before using the handoff, publication checks GitHub's prepare-run workflow,
immutable tooling commit, exact successful qualification attempt and retained
artifact ownership. It downloads the candidate, A/inventory evidence and both
upgrade evidence artifacts by their recorded immutable IDs from that run.
The original receipt checks still require the prepare run, exact candidate and
first-candidate identities. Missing, expired, blocked, incomplete, cross-run or
stale evidence fails publication. Reports are checked against every manifest
asset and approvals from the same immutable tooling. Existing candidate retention
is seven days, so complete the handoff before its artifacts expire. Report
transport uses the release owner's existing trust; it does not authenticate model
authorship. Public publication evidence retains only an accepted clean projection or a
content-free refusal; keep all raw and blocked reader reports private.

The existing final manifest, asset checksums and upgrade receipt checks run in
qualification and again in publication. The existing smoke receipt creation,
verification and optional provenance steps now run in prepare qualification under
the same `tightbeam-release` environment and permissions. Their successful URLs
or original fallback text become part of the frozen release notes. Qualification
adds those notes to the final inventory, binds their digest and retained smoke
receipt digests, reruns A and uploads the final evidence. B must read that final
inventory. Publication rechecks retained receipt bytes and the frozen note digest,
then publishes exactly those notes without regenerating or appending text.

## Release journey coverage

`pnpm test:release` includes the customer release journey. It writes a Linux
candidate with the real manifest writer (server and CLI tar members, an Electron
ZIP with a packed ASAR, the skill and packaged CLI help), then runs the real
inventory, Check A, Check B and publisher scripts as the workflow invokes them.
It covers a clean package; a flagged package blocked by A at assembly with
retained findings; qualify freezing the release notes and smoke receipts into the
evidence before final A, with B reading those exact notes; an internal ID in the
notes blocking final A; the qualify job's handoff record checked by the
prepared-run verifier against a GitHub API stand-in (refusing a failed qualify
job, another run, expired or unfrozen evidence, or other tooling); a
publish-prepared dispatch that fails closed while the B report is missing and a
later one that passes over unchanged candidate bytes; blocked, exactly approved
and non-blank B reports; and refusal of B read before the freeze, edited or
missing notes, edited smoke receipts, B or evidence bound to another candidate,
run or tooling, and changed bytes. A second check asserts the workflow's step
order and artifact wiring. A third runs Check A on optional Tightbeam commands
against the pinned public release proof, with GitHub answered offline: known
commands and flags resolve with release, commit and help-entry evidence, unknown
ones block, and a moved tag, changed source, draft release or sign-in redirect
blocks every reference. A fourth covers reading scope and concrete resolution.
Implementation bundles, source maps, test files, dependencies, licenses and
symbolic links stay in the file inventory with their skip reasons and never become
customer text, even when they contain blocking text. Commands count only inside
code spans and fences, not prose. Archive paths, the built server launcher usage
and the packaged service unit's runtime prerequisite resolve. README links
resolve against the pinned public product source, answered offline. Check B
reads exactly the customer texts with the recorded model, and finalizing without
release notes fails. The reader is a job-owned stand-in that records each
call's room, so the journey proves gate decisions and isolation. It is not a model
read of a real release, an anonymous fetch of the real public release, a check of
the notes after publication (GitHub lets them be edited), or evidence of
TestFlight contents.

## Apple embedded copy and remaining seam

`packages/ios/project.yml` and `SurfAce.xcodeproj/project.pbxproj` invoke
`packages/ios/scripts/embed-operating-skill.sh` after the app build. That script
copies the canonical skill into `SurfAceOperatingSkill/SKILL.md`, compares source
and copied SHA-256, then embeds `manifest.json` with app version/build, skill
SHA-256 and Cloud build, workflow, commit, scheme, action and platform identity.
The existing release-tooling test exercises these byte and identity assertions.
This establishes build-time copying; it does not establish what a processed
TestFlight build actually contains.

The repository has no Xcode Cloud workflow definition or post-archive delivery
hook for **SurfAce Internal Testflight**. The standalone workflow explicitly
excludes the iOS app and merely asks the owner to record the exact Cloud run,
processed build and embedded skill identity. Its iOS simulator test lanes cannot
prove a TestFlight archive's bytes or enforce a Cloud distribution gate.
No live Cloud settings were inspected or changed by this change. The product
executive will assign the exact embedded iPad skill verifier after this draft is
ready and the current frozen release settles. That verifier must provide the
actual Cloud workflow/run identity, source commit, app version/build, processed
TestFlight build identity, archived .app skill bytes and SHA-256, embedded manifest
identity, matching canonical-source SHA-256, and exact archive/build-bound A+B
evidence. A source hash or simulator result alone cannot satisfy that handoff.

The smallest enforceable Apple seam is a post-archive, pre-distribution check in
that actual Cloud workflow: read back SKILL.md and manifest.json from the archived
.app, hash and compare them to the pinned product skill and Cloud identity,
inventory that exact copy for A/B, then permit distribution only with clean
reports identifying that archive/build. Off-CI B requires either a separate
manual promotion of the same processed build or an already available approval
pause; that needs workflow evidence and release-owner approval. Until that seam
is confirmed, the standalone gate does not claim to gate TestFlight. Keep this
gap separate; do not replace existing Apple checks or alter live Cloud settings.

## Apple archive inventory with public CLI proof

On Linux x86_64, inventory the exact exported IPA using the release owner's
archive/export and processed-build identity JSON, then run the same checks:

```sh
python3 scripts/release/customer-boundary/inventory_apple.py SurfAce.ipa \
  --identity identity.json --output inventory.json
python3 scripts/release/customer-boundary/check_customer_references.py inventory.json \
  --output check-a.json
```

`identity.json` supplies `source.commit`, `bundle_id`, `version`,
`processed_build`, `processed_build_id`, `cloud_run_id`, `cloud_workflow_id`,
`archive_id`, `archive_sha256`, `export_id`, `export_sha256`, `ipa_sha256`,
`skill_sha256` and `embedded_manifest_sha256`. The release owner obtains these
from the exact archive/export and processed build, retaining that evidence.
The inventory reads the skill from the IPA, checks embedded manifest and app
identity, and hashes every file. It does not use a source-tree skill.

Apple apps delegate standalone commands to an external CLI. `public-surf-ace.json`
pins its public release tag, peeled source commit, manifest and Linux CLI package
SHA-256. Inventory anonymously fetches those assets, matches the manifest's source
and package identity, and runs the downloaded executable's global and individual
command help. This evidence stays in inventory and A's report alongside the
exact Apple archive/build identity. A independently repeats the public proof and
checks each command's flags against its own help. Changed pins, help, commands
or flags block. Desktop inventories continue using their packaged CLI help.
The pinned public-source README is included as context for B; Apple A checks
the archived guide rather than source-context installation paths. Run Check B
over this same inventory with the existing off-CI reader command.

The desktop public manifest retains format version 2, source and tooling commits
and tags, asset sizes and hashes, dependency and lockfile digests, operating-skill
identity, schema digests and toolchain versions. Build/test commands, simulator
and XCTest details, hosted runner labels and pre-publication approval status are
retained in the candidate's `.receipts/build-provenance.json`, bound to the
manifest SHA-256, rather than published in the manifest. Existing qualification,
upgrade and smoke receipts remain CI evidence. Qualification freezes notes and
smoke evidence without rewriting the candidate manifest; publication verifies
its digest against the checked inventory and uploads those exact manifest bytes.
The publisher's explicit release asset list excludes `.receipts`.
