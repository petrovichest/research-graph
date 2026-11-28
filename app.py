"""Local Research Graph API."""

import os
import re
import secrets
from contextlib import asynccontextmanager
from dataclasses import dataclass
from importlib.resources import files
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Path as PathParam, Request
from fastapi.exceptions import RequestValidationError
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.responses import FileResponse, JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBasic, HTTPBasicCredentials, HTTPBearer
from fastapi.security.utils import get_authorization_scheme_param
from fastapi.staticfiles import StaticFiles

import storage
from models import (
    Graph,
    Link,
    LinkResponse,
    NodeCreation,
    NodeDetail,
    NodeInput,
    NodeResponse,
    RecordedResult,
    Result,
    SearchResult,
    Studies,
    Study,
    StudyInput,
)

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
LOOPBACK_HOST = re.compile(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?", re.I)
CHALLENGE = {"WWW-Authenticate": 'Basic realm="Research Graph"'}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}
RowID = Annotated[int, PathParam(gt=0, le=2**63 - 1)]


@dataclass(frozen=True, repr=False)
class Settings:
    db: Path
    owner_token: bytes
    agent_token: bytes

    @classmethod
    def from_env(cls):
        configured_path = Path(os.environ.get("RESEARCH_GRAPH_DB", ""))
        if not configured_path.is_absolute():
            raise RuntimeError("RESEARCH_GRAPH_DB must be an absolute path outside the repository")
        db = configured_path.resolve()
        if db.is_relative_to(ROOT):
            raise RuntimeError("RESEARCH_GRAPH_DB must be outside the repository")
        if not db.parent.is_dir() or (db.exists() and not db.is_file()):
            raise RuntimeError("RESEARCH_GRAPH_DB must name a file in an existing directory")

        owner = os.environ.get("RESEARCH_GRAPH_OWNER_TOKEN", "")
        agent = os.environ.get("RESEARCH_GRAPH_AGENT_TOKEN", "")
        if (
            not owner.strip() or not agent or owner == agent
            or not all(32 <= ord(c) <= 126 for c in owner)
            or not all(33 <= ord(c) <= 126 for c in agent)
        ):
            raise RuntimeError("Configure distinct printable owner and agent tokens")
        return cls(db, owner.encode("ascii"), agent.encode("ascii"))


@asynccontextmanager
async def lifespan(app):
    settings = Settings.from_env()
    try:
        fd = os.open(settings.db, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        os.close(fd)
    storage.initialize(settings.db)
    app.state.settings = settings
    yield


app = FastAPI(
    title="Research Graph",
    version="1",
    description=(
        "Loopback API for isolated SQLite studies. Use Basic with username owner, "
        "or a configured Bearer token. Study creation and approval are owner-only. "
        "Writes require same-origin browser metadata when present. JSON requests use "
        "application/json. For a Basic POST without Origin, Referer or same-origin "
        "Fetch Metadata, send Content-Type: application/json even when the body is empty. "
        "Credentials and other submitted values are omitted from errors. "
        "Each mutation is a single SQLite transaction. Busy writes may be retried."
    ),
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
)


def origin_key(url, *, origin_header=False):
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not LOOPBACK_HOST.fullmatch(parsed.netloc):
            return None
        if origin_header and (parsed.path or parsed.query or parsed.fragment):
            return None
        port = parsed.port
        if port == 0:
            return None
        return parsed.scheme, parsed.hostname, port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return None


@app.middleware("http")
async def protect_local_requests(request: Request, call_next):
    hosts = request.headers.getlist("host")
    current = None
    if len(hosts) == 1 and LOOPBACK_HOST.fullmatch(hosts[0]):
        current = origin_key(f"{request.scope['scheme']}://{hosts[0]}", origin_header=True)
    if current is None:
        return JSONResponse({"detail": "Unexpected Host header"}, status_code=400)
    if len(request.headers.getlist("authorization")) > 1:
        return JSONResponse({"detail": "Ambiguous Authorization header"}, status_code=400)

    if request.method not in SAFE_METHODS:
        for header in ("origin", "referer"):
            values = request.headers.getlist(header)
            if values and (len(values) != 1 or origin_key(values[0], origin_header=header == "origin") != current):
                return JSONResponse({"detail": "Cross-origin write rejected"}, status_code=403)
        fetch_sites = request.headers.getlist("sec-fetch-site")
        if fetch_sites and fetch_sites != ["same-origin"]:
            return JSONResponse({"detail": "Cross-origin write rejected"}, status_code=403)
        if request.scope["path"].startswith("/api/v1/"):
            content_types = request.headers.getlist("content-type")
            has_json = (
                len(content_types) == 1
                and content_types[0].split(";", 1)[0].strip().lower() == "application/json"
            )
            if content_types and not has_json:
                return JSONResponse({"detail": "Use application/json"}, status_code=415)
            scheme = request.headers.get("authorization", "").partition(" ")[0].lower()
            if scheme == "basic" and not has_json and not (
                fetch_sites or request.headers.get("origin") or request.headers.get("referer")
            ):
                return JSONResponse({"detail": "Same-origin write metadata required"}, status_code=403)

    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/api/v1/"):
        response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


@app.exception_handler(RequestValidationError)
async def validation_error(request, exc):
    details = [
        {
            "loc": issue["loc"][:-1] if issue["type"] == "extra_forbidden" else issue["loc"],
            "type": issue["type"],
            "msg": "Invalid request value",
        }
        for issue in exc.errors()
    ]
    return JSONResponse(
        {"detail": details},
        status_code=422,
    )


basic = HTTPBasic(realm="Research Graph", auto_error=False, description="Local owner with username owner.")
bearer = HTTPBearer(auto_error=False, description="Local agent. Can read, draft, link and record results.")


def owner_credentials(credentials, settings):
    return (
        credentials is not None and secrets.compare_digest(credentials.username, "owner")
        and secrets.compare_digest(credentials.password.encode("ascii"), settings.owner_token)
    )


def owner_only(
    request: Request, credentials: Annotated[HTTPBasicCredentials | None, Depends(basic)],
):
    settings = request.app.state.settings
    if owner_credentials(credentials, settings):
        return
    scheme, token = get_authorization_scheme_param(request.headers.get("authorization"))
    if scheme.lower() == "bearer" and secrets.compare_digest(token.encode("utf-8"), settings.agent_token):
        raise HTTPException(403, "Owner credentials required")
    raise HTTPException(401, "Authentication required", headers=CHALLENGE)


def either_role(
    request: Request,
    credentials: Annotated[HTTPBasicCredentials | None, Depends(basic)],
    agent: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
):
    settings = request.app.state.settings
    if owner_credentials(credentials, settings):
        return
    if agent and secrets.compare_digest(agent.credentials.encode("utf-8"), settings.agent_token):
        return
    raise HTTPException(401, "Authentication required", headers=CHALLENGE)


def database(request: Request):
    return request.app.state.settings.db


DB = Annotated[Path, Depends(database)]
OWNER = [Depends(owner_only)]
auth_errors = {
    400: {"description": "Unexpected Host or ambiguous authorization"},
    401: {"description": "Authentication required"},
    403: {"description": "Write forbidden"},
}
scoped_errors = {404: {"description": "Study or node not found in the requested study"}}
write_errors = {
    415: {"description": "Use application/json"},
    503: {"description": "SQLite is busy. Retry after the indicated delay"},
}
conflict = {409: {"description": "Mutation conflicts with the current graph state"}}


@app.get("/health", description="Public liveness check with no research data.")
def health():
    return {"status": "ok"}


@app.get("/", dependencies=OWNER, include_in_schema=False)
def index():
    file = STATIC / "index.html"
    if not file.is_file() or file.is_symlink() or STATIC.is_symlink():
        raise HTTPException(404, "Static index unavailable")
    return FileResponse(file)


@app.get("/docs", include_in_schema=False)
def docs():
    return get_swagger_ui_html(
        openapi_url="/openapi.json",
        title="Research Graph API",
        swagger_js_url="/docs-assets/swagger-ui-bundle.js",
        swagger_css_url="/docs-assets/swagger-ui.css",
        swagger_favicon_url="/docs-assets/favicon-32x32.png",
        swagger_ui_parameters={"validatorUrl": None, "persistAuthorization": False},
    )


api = APIRouter(prefix="/api/v1", responses=auth_errors)
shared = [Depends(either_role)]


@api.get("/studies", response_model=Studies, dependencies=shared)
def list_studies(db_path: DB):
    with storage.transaction(db_path) as db:
        return {"studies": [dict(row) for row in db.execute("SELECT id, title FROM studies ORDER BY id")]}


@api.post(
    "/studies", response_model=Study, dependencies=OWNER, status_code=201, responses=write_errors,
    description="Create an isolated study. Owner only.",
)
def create_study(payload: StudyInput, db_path: DB):
    with storage.transaction(db_path, write=True) as db:
        cursor = db.execute("INSERT INTO studies(title) VALUES (?)", (payload.title,))
        return {"id": cursor.lastrowid, "title": payload.title}


@api.get(
    "/studies/{study_id}/graph", response_model=Graph, dependencies=shared, responses=scoped_errors,
    description=(
        "Read a study snapshot. Member arrows go from constituent to composite. "
        "Inclusions count all leaf strategy occurrences, including repeats across membership paths. "
        "An individual strategy has one inclusion. Idea edges describe derivation only."
    ),
)
def graph(study_id: RowID, db_path: DB):
    with storage.transaction(db_path) as db:
        study = storage.study(db, study_id)
        links = storage.links_for(db, study_id)
        return {"study": study, "nodes": storage.study_summaries(db, study_id, links), "links": list(map(dict, links))}


@api.get(
    "/studies/{study_id}/search", response_model=SearchResult, dependencies=shared,
    responses=scoped_errors, description="Case-insensitive substring match on titles and rules in one study.",
)
def search(study_id: RowID, db_path: DB, q: str = ""):
    with storage.transaction(db_path) as db:
        storage.study(db, study_id)
        return {"nodes": storage.study_summaries(db, study_id, storage.links_for(db, study_id), q)}


@api.get(
    "/studies/{study_id}/nodes/{node_id}", response_model=NodeDetail, dependencies=shared,
    response_model_exclude_unset=True, responses=scoped_errors,
    description="Read one scoped node and its recorded result or null. Reports are plain text.",
)
def node_detail(study_id: RowID, node_id: RowID, db_path: DB):
    with storage.transaction(db_path) as db:
        node = storage.node_summary(db, study_id, node_id)
        row = db.execute("SELECT payload FROM results WHERE node_id = ?", (node_id,)).fetchone()
        return {"node": node, "results": Result.model_validate_json(row["payload"]) if row else None}


@api.post(
    "/studies/{study_id}/nodes", response_model=NodeCreation, dependencies=shared,
    responses={**scoped_errors, **write_errors},
    description=(
        "Create a draft and links atomically. The study-scoped exact key compares the rule "
        "with Unicode NFC, LF line endings and outer whitespace trimmed, and the sorted list "
        "of direct member IDs including multiplicity. Interior rule text is preserved. "
        "This detects textual duplicates only. Title and idea provenance do not affect identity. "
        "For duplicates the existing node is returned with created=false and no changes are made."
    ),
)
def create_node(study_id: RowID, payload: NodeInput, db_path: DB):
    with storage.transaction(db_path, write=True) as db:
        node, created = storage.create_node(db, study_id, payload)
        return {"node": node, "created": created}


@api.post(
    "/studies/{study_id}/links", response_model=LinkResponse, dependencies=shared,
    responses={**scoped_errors, **conflict, **write_errors},
    description=(
        "Add a source-to-target link within one study. Targets must be drafts. "
        "Cycles through either edge kind are rejected. Member additions cannot change the "
        "composition of approved or checked descendants or create another node's exact key. "
        "Repeating an idea edge is idempotent on a draft. Each member addition counts as an "
        "inclusion. Read the graph before retrying a member addition with an unknown outcome."
    ),
)
def add_link(study_id: RowID, payload: Link, db_path: DB):
    with storage.transaction(db_path, write=True) as db:
        storage.add_link(db, study_id, payload)
        return {"link": payload}


@api.post(
    "/studies/{study_id}/nodes/{node_id}/approve", response_model=NodeResponse, dependencies=OWNER,
    responses={**scoped_errors, **write_errors},
    description="Owner only. Move a draft to approved and freeze its composition. Repeated approval returns the current state.",
)
def approve(study_id: RowID, node_id: RowID, db_path: DB):
    with storage.transaction(db_path, write=True) as db:
        node = storage.node_summary(db, study_id, node_id)
        if node["status"] == "draft":
            db.execute("UPDATE nodes SET status = 'approved' WHERE id = ?", (node_id,))
            node["status"] = "approved"
        return {"node": node}


@api.post(
    "/studies/{study_id}/nodes/{node_id}/result", response_model=RecordedResult, dependencies=shared,
    response_model_exclude_unset=True, responses={**scoped_errors, **conflict, **write_errors},
    description=(
        "Record one result for an approved node and move it to checked atomically. "
        "Equivalent validated submissions are idempotent. Different checked results are rejected. "
        "Condition dates must be explicit UTC timestamps in increasing order. Trade dates are "
        "individually optional. Amounts must be finite. Net profit, turnover, trades and fees "
        "sum across checks. The graph rate is the arithmetic mean of 100 × profit / turnover "
        "over checks with positive turnover. Win rate divides total wins by total trades "
        "when trades exist. The request does not execute any calculation on research data."
    ),
)
def record_result(study_id: RowID, node_id: RowID, payload: Result, db_path: DB):
    with storage.transaction(db_path, write=True) as db:
        result = storage.record_result(db, study_id, node_id, payload)
        return {"node": storage.node_summary(db, study_id, node_id), "results": result}


app.include_router(api)
app.mount("/docs-assets", StaticFiles(directory=files("swagger_ui") / "static"), name="docs-assets")
app.mount("/static", StaticFiles(directory=STATIC, check_dir=False), name="static")
