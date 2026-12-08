export type { InboxItem, InboxResponse } from "@rwdocs/backstage-plugin-rw-common";
import type { InboxItem } from "@rwdocs/backstage-plugin-rw-common";
import { toIso } from "../comments/timestamps";
import { subpathOf } from "../comments/types";
import { authorFromRow } from "../comments/author";
import { snippetFromHtml } from "../comments/snippet";
import type { OwnedThreadRow } from "./InboxStore";

export function joinNonEmpty(parts: string[], sep: string): string {
  return parts.filter(Boolean).join(sep);
}

export function toInboxItem(row: OwnedThreadRow, replyCount: number): InboxItem {
  const viewerPath = joinNonEmpty([row.section_path, subpathOf(row.page_ref)], "/");
  return {
    commentId: row.id,
    siteRef: row.site_ref,
    pageRef: row.page_ref,
    entityRef: row.entity_ref,
    viewerPath,
    pageTitle: row.page_title ?? viewerPath,
    author: authorFromRow(row),
    bodySnippet: snippetFromHtml(row.body_html),
    createdAt: toIso(row.created_at)!,
    updatedAt: toIso(row.updated_at)!,
    replyCount,
  };
}
