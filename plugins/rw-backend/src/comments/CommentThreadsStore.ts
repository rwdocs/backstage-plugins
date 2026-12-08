import { InputError } from "@backstage/errors";
import type { Knex } from "knex";
import { toIso } from "./timestamps";
import type { CommentStatus } from "./types";

export type CommentThreadFilter = "open" | "resolved" | "unanswered";

export interface CommentThreadListRow {
  id: string;
  entity_ref: string;
  site_ref: string;
  page_ref: string;
  status: CommentStatus;
  body_html: string;
  updated_at: Date | string | number;
  reply_count: number;
}

export class CommentThreadsStore {
  constructor(private readonly knex: Knex) {}

  private baseQuery(entityRefs: string[], filter: CommentThreadFilter) {
    const query = this.knex({ c: "comments" })
      .join({ s: "sections" }, function joinSections(this: Knex.JoinClause) {
        this.on("s.site_ref", "c.site_ref").andOn("s.section_ref", "c.section_ref");
      })
      .whereIn("s.entity_ref", entityRefs)
      .where("c.status", filter === "resolved" ? "resolved" : "open")
      .whereNull("c.parent_id")
      .whereNull("c.deleted_at");

    if (filter === "unanswered") {
      query.whereNotExists(
        this.knex({ r: "comments" })
          .select(this.knex.raw("1"))
          .whereRaw("?? = ??", ["r.parent_id", "c.id"])
          .whereNull("r.deleted_at"),
      );
    }
    return query;
  }

  async candidateSiteRefs(entityRefs: string[]): Promise<string[]> {
    if (!entityRefs.length) return [];
    const rows: Array<{ site_ref: string }> = await this.knex("sections")
      .whereIn("entity_ref", entityRefs)
      .distinct("site_ref");
    return rows.map((row) => row.site_ref);
  }

  async listPage(
    entityRefs: string[],
    siteRefs: string[],
    options: { filter: CommentThreadFilter; limit: number; lastKey?: [string | number, string] },
  ): Promise<{ rows: CommentThreadListRow[]; hasMore: boolean }> {
    if (!entityRefs.length || !siteRefs.length) return { rows: [], hasMore: false };
    const query = this.baseQuery(entityRefs, options.filter).whereIn("c.site_ref", siteRefs);
    if (options.lastKey) {
      const [updatedAt, id] = options.lastKey;
      const timestamp = this.knex.client.dialect === "postgresql" ? toIso(updatedAt) : updatedAt;
      if (timestamp === undefined) throw new InputError("Invalid comment threads cursor timestamp");
      query.whereRaw("(??, ??) < (?, ?)", ["c.updated_at", "c.id", timestamp, id]);
    }
    const rows: Array<Omit<CommentThreadListRow, "reply_count">> = await query
      .select(
        "c.id",
        "s.entity_ref",
        "c.site_ref",
        "c.page_ref",
        "c.status",
        "c.body_html",
        "c.updated_at",
      )
      .orderBy("c.updated_at", "desc")
      .orderBy("c.id", "desc")
      .limit(options.limit + 1);
    const hasMore = rows.length > options.limit;
    if (hasMore) rows.length = options.limit;
    if (!rows.length) return { rows: [], hasMore };

    // The selection already established zero replies; a second read could see a newer reply.
    if (options.filter === "unanswered") {
      return { rows: rows.map((row) => ({ ...row, reply_count: 0 })), hasMore };
    }

    const counts: Array<{ parent_id: string; count: string | number }> = await this.knex("comments")
      .select("parent_id")
      .count({ count: "id" })
      .whereIn(
        "parent_id",
        rows.map((row) => row.id),
      )
      .whereNull("deleted_at")
      .groupBy("parent_id");
    const countsByParent = new Map(counts.map((row) => [row.parent_id, Number(row.count)]));
    return {
      rows: rows.map((row) => ({ ...row, reply_count: countsByParent.get(row.id) ?? 0 })),
      hasMore,
    };
  }
}
