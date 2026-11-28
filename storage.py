"""SQLite transactions and per-study graph invariants."""

import json
import sqlite3
import unicodedata
from collections import defaultdict
from contextlib import contextmanager
from graphlib import TopologicalSorter

from fastapi import HTTPException

from models import Link, NodeInput, Result


SCHEMA = """
CREATE TABLE IF NOT EXISTS studies (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
    id INTEGER PRIMARY KEY,
    study_id INTEGER NOT NULL REFERENCES studies(id),
    title TEXT NOT NULL,
    rule TEXT NOT NULL,
    identity TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'checked')),
    UNIQUE (study_id, id),
    UNIQUE (study_id, identity)
);

CREATE TABLE IF NOT EXISTS links (
    id INTEGER PRIMARY KEY,
    study_id INTEGER NOT NULL,
    from_id INTEGER NOT NULL,
    to_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('member', 'idea')),
    CHECK (from_id <> to_id),
    FOREIGN KEY (study_id, from_id) REFERENCES nodes(study_id, id),
    FOREIGN KEY (study_id, to_id) REFERENCES nodes(study_id, id)
);
CREATE INDEX IF NOT EXISTS links_by_study ON links(study_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS unique_idea
    ON links(study_id, from_id, to_id) WHERE kind = 'idea';

CREATE TABLE IF NOT EXISTS results (
    node_id INTEGER PRIMARY KEY REFERENCES nodes(id),
    payload TEXT NOT NULL,
    mean_return_pct REAL,
    net_profit REAL NOT NULL,
    trade_count INTEGER NOT NULL,
    win_rate_pct REAL
);
"""

NODE_QUERY = """
SELECT nodes.id, title, rule, status,
       mean_return_pct, net_profit, trade_count, win_rate_pct
FROM nodes LEFT JOIN results ON results.node_id = nodes.id
WHERE study_id = ?
"""


@contextmanager
def transaction(path, *, write=False):
    db = sqlite3.connect(path, timeout=5, isolation_level=None)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys = ON")
        # Reserve the write lock before reading any graph state used to authorize a mutation.
        db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield db
        db.commit()
    except sqlite3.OperationalError as error:
        primary_code = getattr(error, "sqlite_errorcode", 0) & 255
        if primary_code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise HTTPException(503, "Database busy", headers={"Retry-After": "1"}) from None
        raise
    finally:
        # Closing rolls back an open transaction on every error path.
        db.close()


def initialize(path):
    with transaction(path, write=True) as db:
        for statement in SCHEMA.strip().rstrip(";").split(";"):
            db.execute(statement)


def study(db, study_id):
    row = db.execute("SELECT id, title FROM studies WHERE id = ?", (study_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "Study not found")
    return dict(row)


def node_row(db, study_id, node_id):
    row = db.execute(NODE_QUERY + " AND nodes.id = ?", (study_id, node_id)).fetchone()
    if row is None:
        raise HTTPException(404, "Node not found in study")
    return row


def links_for(db, study_id):
    return db.execute(
        "SELECT from_id, to_id, kind FROM links WHERE study_id = ? ORDER BY id",
        (study_id,),
    ).fetchall()


def membership_counts(links):
    parents = defaultdict(list)
    for edge in links:
        if edge["kind"] == "member":
            parents[edge["to_id"]].append(edge["from_id"])
    counts = {}
    for node_id in TopologicalSorter(parents).static_order():
        counts[node_id] = sum(counts[member] for member in parents[node_id]) or 1
    return counts


def summary(row, counts):
    return {**row, "inclusions": counts.get(row["id"], 1)}


def node_summary(db, study_id, node_id, links=None):
    row = node_row(db, study_id, node_id)
    return summary(row, membership_counts(links if links is not None else links_for(db, study_id)))


def study_summaries(db, study_id, links, query=""):
    counts = membership_counts(links)
    needle = searchable(query).strip()
    rows = db.execute(NODE_QUERY + " ORDER BY nodes.id", (study_id,))
    return [
        summary(row, counts)
        for row in rows
        if needle in searchable(row["title"]) or needle in searchable(row["rule"])
    ]


def searchable(text):
    return unicodedata.normalize("NFC", text).casefold()


def identity(rule, members):
    normalized = unicodedata.normalize("NFC", rule.replace("\r\n", "\n").replace("\r", "\n"))
    return json.dumps([normalized.strip(), sorted(members)], ensure_ascii=False, separators=(",", ":"))


def create_node(db, study_id, payload: NodeInput):
    study(db, study_id)
    source_ids = {edge.from_id for edge in payload.links}
    for source_id in source_ids:
        node_row(db, study_id, source_id)
    key = identity(payload.rule, [edge.from_id for edge in payload.links if edge.kind == "member"])
    existing = db.execute(
        "SELECT id FROM nodes WHERE study_id = ? AND identity = ?", (study_id, key)
    ).fetchone()
    if existing is not None:
        return node_summary(db, study_id, existing["id"]), False

    cursor = db.execute(
        "INSERT INTO nodes(study_id, title, rule, identity) VALUES (?, ?, ?, ?)",
        (study_id, payload.title, payload.rule, key),
    )
    node_id = cursor.lastrowid
    edges = [
        (study_id, from_id, node_id, kind)
        for from_id, kind in dict.fromkeys((edge.from_id, edge.kind) for edge in payload.links)
        if kind == "idea"
    ]
    edges.extend(
        (study_id, edge.from_id, node_id, edge.kind)
        for edge in payload.links
        if edge.kind == "member"
    )
    db.executemany("INSERT INTO links(study_id, from_id, to_id, kind) VALUES (?, ?, ?, ?)", edges)
    return node_summary(db, study_id, node_id), True


def descendants(start, links, *, members_only=False):
    outgoing = defaultdict(set)
    for edge in links:
        if not members_only or edge["kind"] == "member":
            outgoing[edge["from_id"]].add(edge["to_id"])
    seen = {start}
    stack = [start]
    while stack:
        for node_id in outgoing[stack.pop()] - seen:
            seen.add(node_id)
            stack.append(node_id)
    return seen


def add_link(db, study_id, link: Link):
    node_row(db, study_id, link.from_id)
    target = node_row(db, study_id, link.to_id)
    if target["status"] != "draft":
        raise HTTPException(409, "Links may be added only to drafts")

    links = links_for(db, study_id)
    if link.from_id in descendants(link.to_id, links):
        raise HTTPException(409, "Link introduces a cycle")

    if link.kind == "member":
        affected = descendants(link.to_id, links, members_only=True)
        rows = db.execute(
            "SELECT id FROM nodes WHERE study_id = ? AND status != 'draft'", (study_id,)
        )
        if any(row["id"] in affected for row in rows):
            raise HTTPException(409, "An approved or checked composition depends on this draft")
        members = [
            edge["from_id"] for edge in links
            if edge["to_id"] == link.to_id and edge["kind"] == "member"
        ]
        key = identity(target["rule"], [*members, link.from_id])
        duplicate = db.execute(
            "SELECT id FROM nodes WHERE study_id = ? AND identity = ? AND id != ?",
            (study_id, key, link.to_id),
        ).fetchone()
        if duplicate is not None:
            raise HTTPException(409, "Link would duplicate an existing node")
        db.execute("UPDATE nodes SET identity = ? WHERE id = ?", (key, link.to_id))
    elif any(
        edge["kind"] == "idea" and edge["from_id"] == link.from_id and edge["to_id"] == link.to_id
        for edge in links
    ):
        return

    db.execute(
        "INSERT INTO links(study_id, from_id, to_id, kind) VALUES (?, ?, ?, ?)",
        (study_id, link.from_id, link.to_id, link.kind),
    )


def record_result(db, study_id, node_id, result: Result):
    node = node_row(db, study_id, node_id)
    if node["status"] == "draft":
        raise HTTPException(409, "Approve the node before recording a result")
    if node["status"] == "checked":
        saved = Result.model_validate_json(
            db.execute("SELECT payload FROM results WHERE node_id = ?", (node_id,)).fetchone()["payload"]
        )
        if saved != result:
            raise HTTPException(409, "A different result is already recorded")
        return saved

    db.execute(
        """
        INSERT INTO results(node_id, payload, mean_return_pct, net_profit, trade_count, win_rate_pct)
        VALUES (:node_id, :payload, :mean_return_pct, :net_profit, :trade_count, :win_rate_pct)
        """,
        {"node_id": node_id, "payload": result.model_dump_json(exclude_unset=True), **result.summaries()},
    )
    db.execute("UPDATE nodes SET status = 'checked' WHERE id = ?", (node_id,))
    return result
