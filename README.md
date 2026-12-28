# Guarded GitHub PR merge with CI diagnosis and stack handling

Report whether a GitHub pull request is ready to merge and, only when asked,
retarget a stacked one and merge it pinned to its head commit, alone or as an
ordered train.

## For the user

Your builder will give you a one-line command to run it. It asks for the values
below.

| What to enter                                                                                                                     | Kind    | Default  |
| --------------------------------------------------------------------------------------------------------------------------------- | ------- | -------- |
| The repository, as owner/name.                                                                                                    | string  | required |
| The pull request number.                                                                                                          | integer | required |
| Retarget a stacked pull request whose base has gone, wait for checks and merge with the head commit pinned. Off, it only reports. | boolean | `false`  |
| More pull request numbers in the same repository, comma-separated, merged in order after number.                                  | string  | empty    |
| The head commit SHAs you reviewed, comma-separated in pull request order; a pull request whose head differs is not merged.        | string  | empty    |
| With merge only: how long to wait for pending checks, including those a retarget starts.                                          | integer | `30`     |

**What it changes:** nothing, unless `merge` is on. With `merge` it may retarget
a stacked pull request to the default branch (only when its base branch was
merged into the default branch) and merge pull requests with
`gh pr merge --match-head-commit`, so a newer push is never merged unseen. It
never force-pushes, never uses `--admin`, never deletes branches, and never
merges a pull request whose checks failed, are still running, were all skipped,
or that has none. It uses a merge commit unless the repository allows only
squash or rebase.

It reaches GitHub only through the `gh` CLI, signed in as you (`gh auth
login`),
and never reads or records the token `gh` signs in with.

**You get:** One item per pull request: its check counts, each failing job with
its name, link and log tail, head commit, mergeability, review decision, base
branch and whether it has merged or been deleted, whether it is ready and why
not, what was done (none, retargeted, merged, stopped, not reached) with the
merge commit read back, and a one-line text.

### Secrets in what it keeps

A failing job's last 20 log lines, the pull request's title and any error from
`gh` are kept in the result. Other people's programs write those logs, so a
password or token can be in them. Before anything is kept, what looks like one
is replaced with `[redacted]`. In a log, the time before each line, colour codes
and other control characters but tabs, and empty lines are taken out before
that.

**Only these are replaced.** Tabs and line ends count as spaces here. Lengths
are counted in UTF-16 code units, so most emoji count as two or more:

- A token of a kind known by how it starts and how long it is: GitHub's,
  Slack's, AWS's key IDs that start with `AKIA`, and keys that start with `sk-`.
- The value after a name and a `:` or `=`. The name has to end in `token`,
  `secret`, `password`, `passwd`, `api_key`, `api-key` or `apikey`, as
  `DB_PASSWORD` does; capitals don't matter. Only a quote and then spaces may
  stand between the name and the sign. The value is the first word after the
  sign, also when it is on a later line. If that word is `Bearer` or `Basic`,
  the next one on its line goes too, unless it starts with a quote.
- The value after an option whose name ends in one of those words, such as
  `--db-password`, and a space. Between the last `--` before the word and the
  word may stand at most 40 characters, each a letter from A to Z, a digit, `_`
  or `-`. A value that starts with `-` is taken for the next option.
- The word after `Bearer`, `Basic` or `token` in an `Authorization:` header,
  unless that word starts with a quote. Another rule here can still replace what
  is in the quotes: `Authorization: Bearer "token=x"` loses its `x`. The header
  may be written with `=`, and with quotes of its own, as in
  `"Authorization": "Bearer x"`. A name that ends in `Authorization`, as
  `Proxy-Authorization` does, counts too. Elsewhere the word has to start with
  20 letters, digits or signs of `._~+/=-`, or, after `Bearer` or `Basic`, be 8
  characters or longer with a digit or `=` in it.
- In a web address with a plain `://`, what stands between that and the last
  `@`, such as a user name and password: at most 500 characters, without a `/`
  or a space. The `@` itself isn't counted. If there are more, an earlier `@`
  within the limit is used, if there is one.

A value ends at the first space or quote. One that starts with a quote ends at
the closing quote, or at the end of the line if there is none. A quote right
after an odd number of backslashes in a row (one, three, …) doesn't close it;
after an even number (two, four, …) it does. Only a value after a name or an
option can start with a quote.

**Everything else stays readable, secret or not.** These are examples, not a
full list. A rule above can still replace the secret in one of them, such as a
GitHub token after `pass:`.

- No sign after the name: `password x`, "the password is x", a row of a table,
  `<password>x</password>`, `password -> x` or `password%3Dx`. The same goes for
  a name with a backslash before its quote, as in JSON inside a text.
- Something else is the first word after the sign: in `password := x`,
  `password => x` and `password :: x`, only the rest of the sign is replaced. So
  it is with the `|` or `>` that YAML writes before a long value, a bracket
  before a quote, or a comment.
- The value has ended: `cd` in `"ab"cd`, what follows an empty pair of quotes,
  the second line of a value in quotes, and the second word of one without.
- Another name or option: `pass`, `pwd`, `credential`, `password_prod`,
  `--password-file`, `-p x`, `-u me:x`, or an option with another sign or more
  than 40 characters before the word, such as `--db.password x`. With `=`, as in
  `--db.password=x`, the value goes, as after any name. A later `--` starts the
  count again, so `--db.--password x` loses its value.
- After `Bearer` or `Basic`, or after `token` in an `Authorization:` header, a
  value in quotes. Outside such a header, a word after them that the rule above
  doesn't take, such as a short one. In it, any other way to sign in.
- A web address written another way: one that starts with `//`, has backslashes
  before its slashes, or is percent-encoded inside another address.
- A private key.

Some text that is no secret goes too. After the `://` of a web address, that is
anything up to the last `@` or `[redacted]` that has at most 500 characters, and
no `/` or space, between the `://` and itself. That `@` or `[redacted]` isn't
counted; an earlier `[redacted]` among those characters counts as ten. So the
site's name goes when a name such as `token=` follows it, and in a line of JSON
several fields can go, and part of the last one.

**Version 2026.12.10.1 could keep a password it should have hidden.** When a
name such as `token:` came right before another name, it hid the word
`password:` and kept the password:

```text
token:
password: correct-horse
```

Unless another rule caught it, it also missed names such as `DB_PASSWORD`, what
follows the first word of a value in quotes, values after an option, short
values after `Bearer`, any after `Basic`, passwords in web addresses, and a
value whose name was on the line just above the 20 it keeps. Version
2026.12.28.1 hides these, within the limits above. It doesn't change results
that are already stored: swamp keeps the last 20. If a job's log may have held a
secret, look at those results, and change the secret if it is there.

## For the builder

First draft generated by puddleworks-factory from the app spec
`github-pr-merge`. See [CLAUDE.md](CLAUDE.md) for the bounded purpose and what
is out of scope.

Spec:
[where it was agreed](http://127.0.0.1:3002/requests/be84d450-0c49-4f61-a616-6e5b01053b9b),
version 1, hash
`d917904ef219451eb13492013360d935f384f1addc245be259e70d78c5f6178e`.

- Extension: `@puddleworks/github-pr-merge` in
  `extensions/models/github_pr_merge.ts`
- Entry point: workflow `@puddleworks/github-pr-merge` in
  `workflows/workflow-github-pr-merge.yaml`
- Delivery method: `packaged_script`

Create the model instance the workflow runs:

```bash
swamp model create @puddleworks/github-pr-merge github-pr-merge-model \
  --global-arg allowedOwners=<allowedOwners>
```

Run it (a report; nothing changes):

```bash
swamp workflow run @puddleworks/github-pr-merge --input repo=<repo> --input number=<number>
```

Merge a train in order, stopping at the first that is not ready:

```bash
swamp workflow run @puddleworks/github-pr-merge --input repo=<repo> --input number=<first> \
  --input train=<second>,<third> --input merge=true --input waitMinutes=30
```

`waitMinutes` (0 to 180) is one deadline for the whole run, not one per pull
request. A retarget usually starts no new checks (GitHub Actions' `pull_request`
trigger runs on opened, synchronize and reopened by default), so after one poll
the checks that ran against the old base are judged.

The recipe ("is PR 159 in puddle-works/puddleworks-factory ready to merge") and
the workflow share the model instance `github-pr-merge-model`, and swamp runs
one method on an instance at a time. While a merge run waits for checks, a
report waits too and may time out. To keep reports quick, run merges on a second
instance
(`swamp model create @puddleworks/github-pr-merge
github-pr-merge-merges --global-arg allowedOwners=…`,
then `swamp model method run github-pr-merge-merges run --input …`).

Test it:

```bash
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/github_pr_merge.ts
$DENO test --allow-read --allow-write --allow-run --allow-env extensions/models/
```

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The dry
run needs two repository secrets, `SWAMP_API_KEY` and `SWAMP_SIGNIN_TOKEN`:
`swamp auth token create` prints both.
