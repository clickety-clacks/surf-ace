# Customer-boundary release checks

These checks implement the approved release-only customer boundary: references
must resolve for the customer through Check A. They add no pull-request protection or installed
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
paths are exported as mechanical evidence. The public
README comes from the pinned product checkout; CLI help comes from executables
in the native built archives, captured by the existing build lanes. No product
checkout file substitutes for a packaged operating skill.

Check A reads commands only inside Markdown code spans and fences, and checks
those commands and flags against captured packaged help,
relative links and paths against package entries, named skills/roles/rules,
public HTTP links without authentication and internal record identifiers.
It also flags standalone org host names: every host-label token (letters, digits
and inner hyphens) in customer text is lowercased and compared with SHA-256
digests of the protected host inventory, so the names themselves stay out of
public source. A whole label matches in any case, including before a domain
suffix; longer words or labels containing a name do not.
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
arbitrary prose was recognized.
Optional Tightbeam references use `public-integrations.json`: an explicitly
pinned public release tag, peeled source commit and SHA-256 of that release's
CLI help source. A fetches the public release/tag/source anonymously, scopes each
command to its own help entry and checks its flags there. Reports retain the
release URL, source URL, commit, source digest and help-entry digest. This is
versioned public command proof, not a minimum-version restriction or permission
to invoke an internal tool. A changed pin or unsupported command/flag blocks.

The inventory is retained with clean or blocked Check A evidence for 90 days.
Blocked A also retains the candidate, but fails assembly and therefore publication.

## Qualified handoff without rebuilding

Dispatch the existing workflow at the selected immutable tooling tag with
`phase=prepare`, `run_smoke=true`, `run_linux_smoke_only=false`, both product
pins, and the first-candidate upgrade inputs. Leave `publish_release` false;
true is refused. Prepare runs the existing builds, duplicate-build comparisons,
platform tests, smoke and paired upgrade checks. The `qualify` job retains
`release-qualification-attempt-N` only when its prerequisites pass; it never
publishes. Diagnostic prepares cannot provide a qualified handoff.

Qualification freezes release notes and retained smoke receipts, adds the notes
to the inventory, binds their digest and the smoke receipt digests, reruns A and
retains `customer-boundary-qualified-attempt-N`. Publication uses this final
inventory, not the earlier assembly inventory.

The same immutable tooling tag and SHA must be used for prepare and
`publish-prepared`. Integrate workflow changes before electing that tooling and
preparing. Product and tooling are elected separately. A prepare pinned to older
tooling cannot be reused by a publisher on new tooling; a fresh prepare is
required. Do not move existing tags or rewrite a qualification record.

```sh
gh workflow run release-tightbeam.yml --ref "$TOOLING_TAG" \
  -f phase=publish-prepared \
  -f product_tag="$PRODUCT_TAG" -f tooling_tag="$TOOLING_TAG" \
  -f product_commit="$PRODUCT_COMMIT" -f prepared_run_id="$PREPARED_RUN_ID" \
  -f qualification_artifact_id="$QUALIFICATION_ARTIFACT_ID"
```

There is no reader report input or off-CI reader requirement. Check B was removed
from release requirements across the original product rollout. Existing historical
reader reports remain with their original release evidence; they are not inputs
to this workflow. This policy does not change Check A, Apple archive identity
proof, compatibility, qualification or release approval.

Before publication, `verify_prepared_release.py` checks the selected repository,
product/tag, immutable tooling/tag, exact completed prepare workflow and successful
qualification attempt. It verifies distinct qualification, candidate, qualified
boundary and paired upgrade artifact IDs against GitHub, rejecting expired,
cross-run, wrong-attempt or wrong-tooling evidence. Prepare jobs stay skipped
during `publish-prepared`; the existing publisher is the only publication path.

`verify_customer_release.py` preserves the A portion of publication verification:
manifest digest and source/tooling/run identity, exact manifest asset inventory,
asset sizes and hashes, unchanged manifest/checksum text, frozen notes and digest,
retained smoke receipt digests, clean A without errors, the exact inventory digest,
and complete text coverage without duplicates. Findings still require the existing
exact approval entries. Missing, blocked, stale, incomplete or tampered evidence
fails publication. Public verification evidence contains a clean result or a
content-free refusal, without private evidence paths.

The existing source identity, manifest and SHA256SUMS checks, paired upgrade
receipt checks, retained smoke receipt verification, frozen notes and release
environment approval remain in place. Qualification retains the existing smoke
provenance URLs or fallback text in the notes. Publication uploads those exact
notes and candidate bytes without rebuilding or regenerating them. Candidate
retention remains seven days.

## Release journey coverage

`pnpm test:release` drives the real manifest writer, package inventory, Check A,
finalizer and publisher verifier over synthetic Linux archives, packed Electron
ASAR, skill and native help fixtures. It covers clean publication without a
reader report, blocked A at assembly, frozen notes and smoke evidence, stale or
incomplete A, wrong run/tooling/candidate, changed notes, receipts and asset bytes.
The prepared-run verifier uses a GitHub API stand-in to check successful qualify,
exact artifact identities and refusal of failed, expired or mismatched evidence.
Other journeys retain public command/help proof and Apple archive identity tests.
These fixtures prove evidence decisions, not qualification of a real release or
what a processed TestFlight build contains.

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
Apple verification must retain the actual Cloud workflow/run identity, source
commit, app version/build, processed TestFlight build identity, archived .app
skill bytes and SHA-256, embedded manifest identity, matching canonical-source
SHA-256 and exact archive/build-bound Check A evidence. A source hash or simulator
result alone cannot satisfy that handoff. Read back the skill and manifest from
the actual archive/export and inventory those bytes, not a source substitute.
The general removal of Check B requires no reader pause or reader report before
Apple promotion. It does not authorize distribution or change live Cloud settings.
The previously accepted exact build 143 and its historical evidence stay intact.
The standalone workflow does not claim to enforce a Cloud distribution gate.

## Apple archive inventory with public CLI proof

On Linux x86_64, inventory the exact exported IPA using the release owner's
archive/export and processed-build identity JSON, then run Check A:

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
The pinned public-source README remains source context; Apple A checks the
archived guide rather than source-context installation paths.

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
