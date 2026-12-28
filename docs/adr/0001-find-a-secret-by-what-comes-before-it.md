# 0001. Find a secret by what comes before it

## Status

Accepted, 28 Dec 2026, for version 2026.12.28.1. The portfolio manager asked for
the fix that day (Y1163). It is the first decision recorded here.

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
- A name counts when it ends in `token`, `secret`, `password`, `passwd` or
  `api_key`, so `DB_PASSWORD` does. A name that goes on after the word, such as
  `password_prod` or `token-refresh`, doesn't, as before: titles such as "Fix
  token-refresh: handle expiry" would lose a word.
- A value in quotes is replaced as a whole, and the quotes stay. Before, only
  its first word was replaced, together with the quotes. A quote after a
  backslash doesn't end it. Without a closing quote, it goes to the end of the
  line, as an apostrophe in it says nothing about where it ends.
- A value after an option, such as `--password x`, is replaced too, unless it
  starts with `-`: then it is taken for the next option.
- After `Bearer` or `Basic` in an `Authorization` header, any value is replaced.
  Elsewhere it must have 20 characters, or 8 with a digit or `=` among them.
  flaky-test-finder takes any word of 8, but here a title such as "Basic
  authentication support" would lose one.
- What a web address has before its host is replaced, up to the last `@` before
  a slash or space, or up to a value that was already replaced, whichever comes
  later. A password such as `ab@cd-token=ef` holds a name, whose value then
  takes in the `@` and the host; what stands before the name must go too. This
  comes last: earlier, it could take away a name and leave that name's value.
- The log tail is cleaned with one line more than it keeps, as that line can be
  the name of the first value kept.

## Consequences

In the example both words of the second line become `[redacted]`. Hiding too
much is the safe side. Everything 2026.12.10.1 hid is still hidden; made-up
texts were run through both versions to check that.

A secret with no known name or shape stays readable. So do the later words of a
value without quotes, and a word of letters only, under 20 characters, after
`Basic` or `Bearer` outside a header. A password in a web address stays, in
whole or in part, when it holds a slash or a space or is longer than 500
characters. A value without quotes ends at the first quote, also when it is a
whole address: of `token=https://me:ab@cd"ef@example.com`, the end stays.

These shapes stay readable as well. 2026.12.10.1 kept them too, and reading them
would take a wider rule for what may stand between a name and its value, which
is left for a later version:

- a password in an address without a plain `://`: one that starts with `//`, has
  escaped slashes, as JSON can write them, or is percent-encoded inside another
  address;
- a value after `=>`, and one whose quotes are escaped, as in JSON inside a
  text;
- a YAML block value, on the line after `|` or `>`, and any value with something
  else before it, such as a bracket and a quote, a tag or a comment;
- the lines after the first of a value in quotes, what is joined to its closing
  quote, as `cd` in `"ab"cd`, and a value right after an empty pair of quotes;
- an option's value that starts with `-`, and one after an option whose name
  goes on after the word, such as `--password-file`;
- a value in quotes after `Bearer` or `Basic`, and an `Authorization` header
  with anything but `Bearer`, `Basic` or `token`;
- a value after a name outside the list above, such as `pass`, `pwd`,
  `passphrase` or `credential`;
- a private key, as no shape for one is in the list.

A web address loses its host when a name such as `token=` follows it before any
slash, as in `https://example.com?token=x`: nothing in the text says that what
stands there isn't a password. After a slash, the host stays. For the same
reason other text goes when an `@` or a replaced value follows within 500
characters, such as the next field of a line of JSON.

Results that are already stored are not rewritten; the README says what to do
about them.
