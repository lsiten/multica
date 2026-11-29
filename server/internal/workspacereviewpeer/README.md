# Workspace review WebRTC protocol

The requester offers a peer and the runtime answers. Exchange complete SDP over authenticated signaling. The runtime accepts an offer only after binding the account, workspace, runtime and resource scope. The runtime supplies this scope through its Go handler and cancels the responder's lifetime context at revocation or expiry. Each handler call must check current access, resolve selections within the authorized resource, and honor the operation context.

An offer can request `?directory_authority=1`. For an eligible directory, the API derives `directory_authority` from the authenticated binding and sends its `directory_id` and `file_operations_supported` values with the SDP. Only offers receive this field. A client can use it to read the first directory page on the peer and resolve individual file identities when selected. Directory rows travel on the data channel, and file mutations use their existing authorization checks.

## Data channel

On both peers, create the data channel before signaling. The browser setup is:

```js
const channel = peer.createDataChannel("workspace-review-v1", {
  negotiated: true,
  ordered: true,
  id: 2
});
```

Leave both partial-reliability options unset. Each request or response is a single UTF-8 JSON **text** message (`channel.send(JSON.stringify(frame))`). Use one JSON object with no prefix, delimiter or continuation. The entire encoded request may be up to 4,096 bytes and the entire response may be up to 32,768 bytes. Both limits include JSON envelope and escapes. A browser can use `TextEncoder` to check encoded byte length.

## Requests and responses

```json
{"id":1,"op":"directories.list","path":"src","limit":40}
```

Send strictly increasing positive unsigned 32-bit integers as request IDs. By default, send a new request only after the previous response arrives. A client can offer `?parallel_reads=1`. An answer with `parallel_reads: true` allows one in-flight Git request (an operation beginning with `git.`) and one in-flight file request on the same channel. Their responses may arrive in either order. Match each response by ID. The responder closes the peer for duplicate or out-of-order request IDs, overlapping requests of the same class (any overlap on sequential peers), malformed envelopes, binary messages, or oversized request messages. Envelope keys are case-sensitive and unique. Top-level field values cannot be null.

An offer can opt into read cancellation with `?cancel_reads=1`. Only an answer that includes `cancel_reads: true` enables the control frame `{"id":1,"op":"cancel"}`. Send it with the in-flight request's ID when no caller still needs the result. It cancels that handler context. The responder still sends one response for the read, using `failed` if cancellation wins, before accepting a new read of the same class. A cancel racing an already sent response is ignored.

| Operation | Optional selectors |
| --- | --- |
| `git.overview` | `path` |
| `git.branches` | `path`, `cursor`, `limit` |
| `git.history` | `path`, `ref`, `cursor`, `limit`, or the history position below in place of `cursor` |
| `git.repositories` | `cursor`, `limit` |
| `directories.list` | `path`, `cursor`, `limit`, or the directory position below in place of `cursor` |
| `file.preview` | required `path`, optional `limit` in bytes and `content_revision`, optional `preview_offset` with a revision |
| `file.search` | required `search` object with `query` and `paths` |
| `git.review.capabilities` | none |
| `git.review` | action-specific fields below, optional `limit` in items |

Path is a clean, slash-separated relative path of at most 1,024 UTF-8 bytes. An empty or omitted metadata path selects the authorized root. Absolute paths, backslashes, colons, dot segments and control characters are rejected. A history ref is at most 256 UTF-8 bytes, contains no control characters, and cannot start with `-`. Empty or omitted history refs leave selection to the handler. A cursor is opaque and contains at most 1,024 ASCII letters, digits, underscores or hyphens. The metadata page limit is an integer from 1 to 100, with a zero or omitted limit selecting a bounded host default. Empty string and zero selectors are treated as omitted.

Offer `?directory_positions=1` to resume a directory listing over an authorized peer using a previous page's `next_offset` and `listing_revision`. An answer with `directory_positions: true` accepts these values as `directory_offset` and `listing_revision` on `directories.list`. Send a positive offset no greater than 2,147,483,647 and a 64-character lowercase hexadecimal revision without a cursor. Keep using the returned offset and revision for later pages of a listing started over HTTPS. When a continuation's directory revision has changed, the runtime returns `{"directory_changed":true}` as the result. Restart from the first page to read the new listing. A current page with names outside the peer path format still fails and can use the same offset and revision on the authenticated HTTPS route.

Offer `?history_positions=1` to continue a history listing from HTTPS or from a previous peer. An answer with `history_positions: true` accepts the previous page's positive `next_offset` (up to 2,147,483,647) as `history_offset` and its full `head` object ID as `ref`. Omit `cursor` when supplying this position. The runtime reads from the selected checkout and accepts the pinned commit only while it is still reachable from the checkout's HEAD. If it confirms the commit is no longer an ancestor, the continuation returns `{"git_history_changed":true}` as its result. Start a fresh history listing to read the new HEAD. A returned cursor is bound to the same `ref` on this peer.

Send `file.preview` explicitly for a regular file on a managed runtime advertising `workspace-review-preview-v1`. Its limit is 1–4,096 bytes, with zero or omission selecting 4,096 bytes. A runtime advertising `workspace-review-preview-ranges-v1` accepts a positive `preview_offset` with the original `content_revision`. Continue at the previous response's `next_offset` to stay on a UTF-8 code point boundary. A supplied `content_revision` is a 64-character lowercase hexadecimal digest, obtained from the authorized workspace item lookup or a prior preview. A mismatch returns `{"file_changed":true}` as the result before any content is read. If the file changes during the read, the same result replaces the bytes. Open the file again to obtain its current revision.

The reply contains `path`, `content_revision`, and `content` with `text`, `encoding: "utf8"`, `offset`, `next_offset`, `size`, and `has_more`. The preview ends before a UTF-8 rune that crosses the requested boundary. Invalid text or binary control characters in the inspected range fail the request, as do symbolic links and protected paths. `has_more` describes the file size. Mutations and downloads use separate surfaces.

With `workspace-review-search-v1`, send a literal case-insensitive query of at most 256 UTF-8 bytes and up to eight distinct relative file paths. The runtime scans at most the first 64 KiB of each file and returns `files` in request order. Each row reports `failed`, `truncated` and up to three matching lines with snippets. Rows with matches include `content_revision`. A match carries a one-based line and column, a UTF-16 offset in the file, a UTF-16 offset and length within the snippet, and `window_offset`. Use the latter byte position with the returned revision for a separate `file.preview` when the user opens a result.

### Git review

On a peer bound to an exact checkout root, send `{"id":1,"op":"git.review.capabilities"}` first. A runtime supporting this extension replies with `{"git_review":true}` under `result`. An older runtime responds with `bad_request` and keeps existing operations available. Cache negotiation for that peer only.

`git.review` uses the checkout root from signaling. Send `action` and the applicable selectors as top-level fields on this operation only. A `file_path` identifies a literal, slash-separated changed path of at most 3,072 bytes in the authorized comparison or index. Use the existing HTTPS review route when direct negotiation or a bounded read is unavailable.

On supported runtimes, comparison manifests, index overviews and explicit file selections include an opaque, optional `git_grant` valid for up to five minutes. A replacement peer can send that grant with the same comparison or index selectors, or with the same selected file, version and target. File and context pages still use their own offsets. Signaling must authorize the replacement for the same workspace, actor, runtime and checkout. A file grant only authorizes the selected path, and a comparison grant only authorizes listing changes and explicitly selecting a file. A valid grant does not recapture a snapshot. Legacy replies omit the grant.

| Action | Selectors |
| --- | --- |
| `git_manifest` | `git_scope: "branch"` and `target`, or `git_scope: "commit"` and `commit_sha` |
| `files` | previously issued comparison `version_id`, its `target`, optional `offset` |
| `git_manifest` for a chosen file | previously issued comparison `version_id`, its `target`, and `file_path` |
| `index` overview | `index_side: "overview"` |
| `index` for a chosen file | `index_side: "staged"` or `"unstaged"`, the overview's `index_id`, `head`, `branch`, and `file_path` |
| `file` or `context` | the chosen file's issued `version_id`, its `target`, exact `file_path`, optional `offset` |

The result uses the existing HTTPS page JSON directly under `result`. Comparison and index overviews carry metadata. Selecting a changed file yields a version for its pinned patch pages. Versions and the latest overview identity are admitted on the peer that issued them. A page can contain fewer than `limit` items to fit the frame, so continue from the returned `next_offset` or `next_line`. An oversized index receipt or indivisible row returns `too_large`.

```json
{"id":1,"result":{"entries":[{"name":"components"}],"nextCursor":"page_2"}}
```

```json
{"id":1,"error":"too_large"}
```

The sole response echoes the ID and contains either a bounded object under `result` or an error code under `error`. `bad_request` means an unsupported operation or invalid selectors. `too_large` means the result exceeds the frame limit. `failed` covers handler errors or invalid handler results. Errors contain no application details and allow another sequential request on the same peer. Discard responses after cancellation or closure, and close for any unexpected response ID or invalid envelope.

Use bounded queries and page construction in the runtime handler. `limit` caps page items, but the handler may return fewer so the payload and envelope fit in one frame. Put the next cursor in the result when there are more items. Validate each cursor against the current operation, selection and authorized scope. If a result exceeds the limit, the transport returns an error without sending partial data.

## Lifetime

A Go peer lasts up to five minutes and can be closed sooner by canceling its lifetime context. Each Go call and handler has a ten-second ceiling. The shared app requester drains the result of a canceled read so the next authorized read can reuse the same ordered channel. Peers without cancellation support keep running the in-flight read until it returns or times out. A different read may wait briefly for that response before using its existing fallback. The Go requester closes the peer when its in-flight call is canceled. Channel closure cancels responder work when observed. The responder's own deadline also bounds the operation context if the remote connection disappears before delivering closure. Reopen through authenticated signaling after closure to make another request.
