# RW backend API

## Read Markdown from navigation

Under the RW backend plugin URL, request `/site/:namespace/:kind/:name/navigation`
with an optional `sectionRef` query parameter. A readable item or active `scope`
includes a `page` object, for example:

```json
{ "sectionRef": "system:commerce/payments-api", "subpath": "runbook" }
```

Pass those fields as URL-encoded query parameters to
`/site/:namespace/:kind/:name/markdown` on the same site. The response is
`{ "markdown": "…" }`. A section root has `subpath: ""`. Entries without a
resolvable Markdown target, such as virtual folders, omit `page` but stay in the
navigation tree. A section entry can have both `section` for browsing and `page`
for reading its landing page.

## List comment threads by catalog entity

Use `GET /comments/threads` under the RW backend plugin URL. Pass one or more
fully qualified `entityRef` query parameters (`kind:namespace/name`, up to 50):

```text
GET /comments/threads?entityRef=system:default/payments&entityRef=component:default/billing&filter=open&limit=25
```

The filter matches the entity the site index attributes the thread's section to.
It does not match by host site or include descendant sections attributed to other
entities. Only threads with an indexed section are included.

- `filter=open` (default) includes open threads with or without replies.
- `filter=resolved` includes resolved threads.
- `filter=unanswered` includes open threads with no non-deleted replies.
- `limit` is an integer from 1 to 100 (default 50). Results are ordered by the
  root comment's update time, newest first. Adding a reply doesn't change that order.
- If `pageInfo.nextCursor` is present, pass it as `cursor` with the same entity
  refs and filter. If absent, there are no more results. Each page reflects the
  current index and permissions, not a snapshot of the first page.

```json
{
  "items": [
    {
      "entityRef": "component:default/billing",
      "siteRef": "component:default/docs-host",
      "pageRef": "section:default/billing#guide",
      "threadId": "01952fbc-7d40-7000-8000-000000000001",
      "status": "open",
      "bodySnippet": "Could we add a rollback example?",
      "replyCount": 1
    }
  ],
  "pageInfo": {}
}
```

Each item is a non-deleted top-level comment. `bodySnippet` is plain text;
`replyCount` includes both open and resolved replies but excludes deleted ones.
To read the discussion, URL-encode the refs so the `#` in `pageRef` reaches the
server rather than becoming a URL fragment:

```ts
const params = new URLSearchParams({ siteRef, documentId: pageRef });
const discussionPath = `/comments?${params}`;
```

The caller needs comment-read permission and must be able to read each thread's
host site in the catalog. Inaccessible hosts are excluded before pagination and
are rechecked on every page. The endpoint returns `404` when comments are disabled.
