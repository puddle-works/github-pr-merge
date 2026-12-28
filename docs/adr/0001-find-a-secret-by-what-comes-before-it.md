# 0001. Find a secret by what comes before it

## Status

Written on 28 Dec 2026 for version 2026.12.28.1, after the portfolio manager's
decision Y1163 that day asked for the fix. What was decided: a secret's value is
found by the name before it, and the name is not replaced with it. It is the
first decision recorded here. The wording was corrected the same day, after
reviews: it now gives the rule for what stays readable.

## Context

A result holds the last 20 log lines of each failing job, the title of the pull
request and `gh`'s errors. `redact` replaces what looks like a secret in them.
It replaced a name and its value together, one kind of secret after the other.
That went wrong when a name had no value and another name followed:

```text
token:
password: correct-horse
```

It took `password:` for the value of `token:` and replaced it. Nothing then said
that `correct-horse` was a password, so it was kept. The same happened on one
line (`invalid token: password: …`), after `Bearer`, and when a long word such
as `sk-…-password` looked like a token itself.

@puddleworks/flaky-test-finder had the same fault and fixed it in 2026.12.28.2.

## Decision

- A value is found by the name before it, as in flaky-test-finder. The name is
  only looked at and not replaced, so a word can be hidden as one name's value
  and still count as the name of the next. All kinds that go by what comes
  before them are one expression, which sees the text as it came. The shapes of
  known tokens come after it.
- A name counts when it ends in `token`, `secret`, `password`, `passwd`,
  `api_key`, `api-key` or `apikey`, in capitals or not, so `DB_PASSWORD` does.
  Then a quote may come, then spaces, then `:` or `=`, then spaces, then the
  value. Tabs and line ends count as spaces, here and below. A `Bearer` or
  `Basic` there goes together with the next word on its line, unless that word
  starts with a quote. A name that goes on after the word, such as
  `password_prod` or `token-refresh`, doesn't, as before: titles such as "Fix
  token-refresh: handle expiry" would lose a word.
- A value in quotes is replaced as a whole, and the quotes stay. Before, its
  first word at most was replaced, together with a quote beside it. A quote
  right after an odd number of backslashes in a row doesn't end it; after an
  even number it does, as each pair of backslashes belongs together. Without a
  closing quote, it goes to the end of the line, as an apostrophe in it says
  nothing about where it ends.
- A value after an option whose name ends in one of those words and a space,
  such as `--password x`, is replaced too, unless it starts with `-`: then it is
  taken for the next option. Between the last `--` before the word and the word
  may stand at most 40 characters, each a letter from A to Z, a digit, `_` or
  `-`.
- After `Bearer`, `Basic` or `token` in an `Authorization` header, a word is
  replaced, however short, unless it starts with a quote. That exception is to
  this rule only: another rule can still replace what is in the quotes, as in
  `Authorization: Bearer "token=x"`, which loses its `x`. The header is found as
  a name is: the word may have something before it, as in `Proxy-Authorization`,
  and `=` counts as `:` does. The header's own quotes may stand before the `:`
  and before the `Bearer`. Elsewhere it must start with 20 letters, digits or
  signs of `._~+/=-`, or, after `Bearer` or `Basic`, have 8 characters with a
  digit or `=` among them. flaky-test-finder takes any word of 8, but here a
  title such as "Basic authentication support" would lose one.
- What a web address has before its host is replaced, up to the last `@` before
  a slash or space, or up to a value that was already replaced, whichever comes
  later. At most 500 characters may stand between the `://` and that `@` or
  `[redacted]`, which isn't counted itself; an earlier `[redacted]` among them
  counts as ten. A password such as `ab@cd-token=ef` holds a name, whose value
  then takes in the `@` and the host; what stands before the name must go too.
  This comes last: earlier, it could take away a name and leave that name's
  value.
- The log tail is cleaned with one line more than it keeps, as that line can be
  the name of the first value kept. Times, colour codes and other control
  characters but tabs, and empty lines are taken out of a log before it is
  cleaned.
- Lengths are counted in UTF-16 code units, as JavaScript does, so most emoji
  count as two or more.

## Consequences

In the example both words of the second line become `[redacted]`. Hiding too
much is the safe side. Everything 2026.12.10.1 hid is still hidden; made-up
texts were run through both versions to check that.

Only what the decision above names is hidden, and only up to where its value
ends. Everything else stays readable, as it did in 2026.12.10.1. So a secret
stays in these cases, unless another rule above matches it:

- no `:` or `=` follows its name, a quote and spaces aside: `password x`, a row
  of a table, a line of `.netrc`, an XML element, `->`, a percent-encoded `=`,
  and a name whose quote has a backslash before it, as in JSON inside a text;
- something else is the first word after the sign: the rest of `:=`, `=>` or
  `::` before a space, YAML's `|` or `>`, a bracket before a quote, a tag or a
  comment;
- its value has ended: at the first space or quote, or, in quotes, at the
  closing quote or the end of the line. What is joined to a closing quote, as
  `cd` in `"ab"cd`, what follows an empty pair of quotes, and a later line stay.
  Of `token=https://me:ab@cd"ef@example.com`, the end stays;
- its name or option isn't one of those above: `pass`, `pwd`, `credential`,
  `password_prod`, `--password-file`, `-p` or `-u`, or the option has another
  sign or more than 40 characters before the word, as `--db.password x` and
  `--auth:token x` do. With `=` for the space, its value goes, as after any
  name. A later `--` starts the count again, so `--db.--password x` and
  `--auth:--token x` lose their value;
- it follows an option and starts with `-`;
- it follows `Bearer` or `Basic`, or `token` in a header, in quotes, or, outside
  a header, as a word that the rule above doesn't take, such as a short one; or
  its header names another way to sign in;
- it is in a web address without a plain `://`, or its password there has a
  slash or a space in it, or more than 500 characters, the user name included,
  stand between the `://` and the `@` after it;
- it is a private key, or anything else without such a name or shape.

These are examples of the rule, not a list to be completed. Reading more of them
would take a wider rule for what may stand between a name and its value, which
is left for a later version.

A web address loses its host when a name such as `token=` follows it before any
slash, as in `https://example.com?token=x`: nothing in the text says that what
stands there isn't a password. After a slash, the host stays. For the same
reason other text goes up to the last `@` or replaced value that has at most 500
characters, and no `/` or space, between the `://` and itself. In a line of JSON
several fields can go, also ones without an `@`, and part of the last: after the
`@`, the rest of it stays.

Results that are already stored are not rewritten; the README says what to do
about them.
