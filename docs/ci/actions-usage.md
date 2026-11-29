# GitHub Actions usage

Before pushing a batch of PR updates or starting release week, check the current
UTC month's organization Actions usage. Recheck after a large batch and compare
with the previous month's usage at the same point in the month.

With existing organization billing read access, use GitHub CLI and jq from a
local Bash shell.

```bash
set -euo pipefail
year=$(date -u +%Y)
month=$(date -u +%m)
month=${month#0}
gh api "organizations/clickety-clacks/settings/billing/usage?year=$year&month=$month" |
  jq -r '
    .usageItems | map(select((.product | ascii_downcase) == "actions"
                            and (.unitType | ascii_downcase) == "minutes"))
    | group_by(.sku)
    | (["SKU", "Minutes", "Gross", "Net"] | @tsv),
      (.[] | [.[0].sku, (map(.quantity) | add),
                         (map(.grossAmount) | add), (map(.netAmount) | add)] | @tsv)
  '
```

Review the macOS rows first. Check the organization billing dashboard for
remaining capacity and in-flight usage, which may take time to appear in the
report. If a release or batch would exhaust capacity, coordinate its timing with
the release owner before starting it. Use the same report with a prior year and
month to compare usage. A permissions error means the report is unavailable.
Ask someone who already has billing read access for the figures.

PR release-tooling checks run on Linux. For each exact release candidate, run
**Release tooling tests** by dispatching it from the candidate's immutable
`surf-ace-v…` product tag after checking capacity. Confirm that both macOS
packaging jobs and **compare-macos** ran and passed. They verify macOS archive
reproducibility and public CLI command parity with Linux. The standalone release
workflow retains its own publication gates.

For investigation, GitHub Actions run history can break down completed job
runtime by workflow, job and runner label. Include every run attempt and time
spent by cancelled jobs. Job elapsed minutes and billed minutes are separate
measures. [Billing usage API](https://docs.github.com/en/rest/billing/usage)
