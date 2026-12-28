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
is replaced with `[redacted]`. This catches the common ways to write one, not
all:

- well-known kinds of token, such as GitHub's, Slack's and AWS's;
- the value right after a name such as `password:`, `DB_PASSWORD=` or
  `api_key:`, on the same line or the next: all of it in quotes on one line, or
  else its first word;
- the value right after an option such as `--password` or `--token`;
- what follows `Bearer` or `Basic` in an `Authorization:` header, and elsewhere
  if it is 20 characters or longer, or 8 or longer with a digit or `=` in it;
- a user name and password in a web address, such as `https://me:x@example.com`,
  if the address is written with a plain `://`.

**It can't recognise every secret.** One with no such name or shape stays
readable. A private key isn't recognised and is kept. These stay too, in whole
or in part:

- After a name: a value whose name goes on after the word, as in
  `password_prod:`, or is another word, such as `pass`, `pwd`, `passphrase` or
  `credential`. A value after `=>`, or after quotes written with backslashes, as
  in JSON inside a text. A value on the line after `|` or `>`, as YAML writes
  long ones. A value with something else before it, such as a bracket and a
  quote, or a comment.
- Of the value itself: without quotes around it, what comes after the first
  space or quote. In quotes, the lines after the first, and what is joined to
  the closing quote, as `cd` in `"ab"cd`. Right after an empty pair of quotes,
  all of it.
- After an option: a value that starts with `-`, as it looks like the next
  option, and one after a longer name, such as `--password-file`.
- After `Bearer` or `Basic`: a value in quotes, and any other way to sign in
  that an `Authorization:` header names.
- In a web address: a password with a `/` or a space in it, or longer than 500
  characters. And any password in an address without a plain `://`: one that
  starts with `//`, has backslashes before its slashes, or is percent-encoded
  inside another address.

After the `://` of any web address, other text can be hidden too: up to an `@`
or a `[redacted]` that comes within 500 characters without a `/` or a space
before it. So the site's name goes when a name such as `token=` follows it.

**Version 2026.12.10.1 could keep a password it should have hidden.** When a
name such as `token:` came right before another name, it hid the word
`password:` and kept the password:

```text
token:
password: correct-horse
```

It also missed names such as `DB_PASSWORD`, all but the first word of a value in
quotes, values after an option, short values after `Bearer`, any after `Basic`,
passwords in web addresses, and a value whose name was on the line just above
the 20 it keeps. Version 2026.12.28.1 hides these, within the limits above. It
doesn't change results that are already stored: swamp keeps the last 20. If a
job's log may have held a secret, look at those results, and change the secret
if it is there.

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
