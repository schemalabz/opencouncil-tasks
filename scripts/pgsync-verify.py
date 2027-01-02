"""Compare every document of a search index with the database views that PGSync reads.

The matrix (pgsync-matrix.sh) shows which changes reach the index live. This check shows
that the index holds what the views hold: after a bootstrap, after a release, or when a
search result looks wrong. It only reads, from PostgreSQL in a read-only session and from
Elasticsearch with _search.

It runs inside the PGSync image, which has psycopg2, and takes the daemon's environment:
PG_URL, ELASTICSEARCH_URL, ELASTICSEARCH_API_KEY_ID and ELASTICSEARCH_API_KEY. INDEX names
the index or alias to check. Use it on a local database: how to run it on production is not
decided, because the read-only database user cannot read the search views yet, and the
daemon's own credentials can write.

    docker run --rm -i --network=host --entrypoint python3 -e PG_URL -e ELASTICSEARCH_URL \\
      -e ELASTICSEARCH_API_KEY_ID -e ELASTICSEARCH_API_KEY -e INDEX=subjects_test \\
      opencouncil/pgsync:7.3.0-columns - < scripts/pgsync-verify.py

The daemon keeps writing while the check runs, and a new document becomes visible to a
search only after a refresh. When anything differs, the whole check runs again after
RECHECK_SECONDS (default 30), and only the second run is reported. A change to a
field that does not sync live (opencouncil elasticsearch/README.md, "What syncs live") stays
a mismatch until the next sync of that subject.

Exit status: 0 when every document matches, 1 otherwise.
"""
import base64, json, os, sys, time, urllib.request
from collections import Counter, defaultdict

import psycopg2
import psycopg2.extras

INDEX = os.environ["INDEX"]
ES = os.environ["ELASTICSEARCH_URL"].rstrip("/")
AUTH = "ApiKey " + base64.b64encode(f'{os.environ["ELASTICSEARCH_API_KEY_ID"]}:{os.environ["ELASTICSEARCH_API_KEY"]}'.encode()).decode()
RECHECK_SECONDS = int(os.environ.get("RECHECK_SECONDS", "30"))
# Fields that are large or that no check reads.
EXCLUDES = ["speaker_contributions.text", "description", "context", "location_geojson", "*embedding*", "*semantic*"]

db = psycopg2.connect(os.environ["PG_URL"])
db.set_session(readonly=True, autocommit=True)


def rows(sql, args=None):
    with db.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(sql, args)
        return cur.fetchall()


def es(path, body):
    req = urllib.request.Request(f"{ES}/{INDEX}/{path}", data=json.dumps(body).encode(),
                                 headers={"Authorization": AUTH, "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=120))


def documents():
    docs, after = {}, None
    while True:
        body = {"size": 500, "sort": [{"id": "asc"}], "_source": {"excludes": EXCLUDES}}
        if after:
            body["search_after"] = after
        hits = es("_search", body)["hits"]["hits"]
        if not hits:
            return docs
        for h in hits:
            docs[h["_id"]] = h["_source"]
        after = hits[-1]["sort"]


def expected():
    """What each document should hold, from the tables and the views PGSync reads."""
    subjects = {r["id"]: r for r in rows('''
      SELECT s.id, s.name, s."cityId", s."topicId", s."personId", m.released, m."administrativeBodyId",
             to_char(m."dateTime", 'YYYY-MM-DD"T"HH24:MI:SS') AS date, l.text AS location_text
      FROM "Subject" s JOIN "CouncilMeeting" m ON m.id = s."councilMeetingId" AND m."cityId" = s."cityId"
      LEFT JOIN "Location" l ON l.id = s."locationId"''')}
    party = {r["id"]: r["party_id"] for r in rows('SELECT id, party_id FROM "IntroducedByPartyView"')}
    count = {r["id"]: r["contributor_count"] for r in rows('SELECT id, contributor_count FROM "SubjectMetricsView"')}
    contributions = defaultdict(set)
    for r in rows('SELECT "subjectId", id, speaker_person_id, speaker_party_id, speaker_name FROM "SpeakerContributionSearchView"'):
        contributions[r["subjectId"]].add((r["id"], r["speaker_person_id"], r["speaker_party_id"], r["speaker_name"]))
    return subjects, party, count, contributions


def compare(docs, subjects, party, count, contributions):
    """{field: {subject id: (expected, indexed)}} for every field that differs, and the fields checked."""
    bad, checked = defaultdict(dict), Counter()
    for sid in set(subjects) | set(docs):
        s, d = subjects.get(sid), docs.get(sid)
        if s is None or d is None:
            bad["document exists"][sid] = (s is not None, d is not None)
            continue
        got_contributions = {(c.get("contribution_id"), c.get("speaker_person_id"), c.get("speaker_party_id"), c.get("speaker_name"))
                             for c in (d.get("speaker_contributions") or [])}
        for field, want, got in [
            ("name", s["name"], d.get("name")),
            ("city_id", s["cityId"], d.get("city_id")),
            ("topic_id", s["topicId"], d.get("topic_id")),
            ("introduced_by_person_id", s["personId"], d.get("introduced_by_person_id")),
            ("meeting_released", s["released"], d.get("meeting_released")),
            ("meeting_date", s["date"], (d.get("meeting_date") or "")[:19]),
            ("administrative_body_id", s["administrativeBodyId"], d.get("administrative_body_id")),
            ("location_text", s["location_text"], d.get("location_text")),
            ("introduced_by_party_id", party.get(sid), d.get("introduced_by_party_id")),
            ("contributor_count", count.get(sid) or 0, d.get("contributor_count") or 0),
            ("speaker_contributions", contributions.get(sid, set()), got_contributions),
        ]:
            checked[field] += 1
            if want != got:
                bad[field][sid] = (want, got)
    return bad, checked


watched = {r["table_name"]: set(r["columns"] or []) for r in rows("SELECT table_name, columns FROM public._view WHERE table_name = 'CouncilMeeting'")}
missing = {"released", "name", "dateTime"} - watched.get("CouncilMeeting", set())
print(f"_view: CouncilMeeting watches {sorted(watched.get('CouncilMeeting', []))}" + (f" — MISSING {sorted(missing)}" if missing else ""))


def run():
    docs = documents()
    subjects, party, count, contributions = expected()
    bad, checked = compare(docs, subjects, party, count, contributions)
    return docs, subjects, party, contributions, bad, checked


docs, subjects, party, contributions, bad, checked = run()
if bad:
    print(f"{len({sid for found in bad.values() for sid in found})} subjects differ; checking everything again in {RECHECK_SECONDS}s")
    time.sleep(RECHECK_SECONDS)
    docs, subjects, party, contributions, bad, checked = run()
print(f"index {INDEX}: {len(docs)} documents; database: {len(subjects)} subjects, "
      f"{sum(1 for v in party.values() if v)} with an introducer party, "
      f"{sum(len(v) for v in contributions.values())} contributions "
      f"({sum(1 for v in contributions.values() for c in v if c[1] is None)} with no person record)")

for field in checked:
    n = len(bad.get(field, {}))
    print(f"{'OK ' if n == 0 else 'BAD'} {field}: {checked[field] - n}/{checked[field]} match")
if bad.get("document exists"):
    print(f"BAD document exists: {len(bad['document exists'])} subjects or documents without a counterpart")
for field, found in bad.items():
    for sid, (want, got) in list(found.items())[:3]:
        print(f"  {field} {sid}\n    database: {str(want)[:200]}\n    index:    {str(got)[:200]}")
sys.exit(1 if bad else 0)
